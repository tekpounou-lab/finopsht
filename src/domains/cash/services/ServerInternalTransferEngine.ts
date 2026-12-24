import { getAdminFirestore } from "../../../lib/firebaseAdmin";
import {
  InternalTransfer,
  InternalTransferLifecycleEvent,
  InternalTransferReceiptEvent,
  CashTill,
  BranchSafe,
  TillSession,
  TellerTransaction,
  TransferSourceType,
  TransferDestinationType,
  CurrencyCode
} from "../../../types/cashManagement";
import { LedgerTransaction } from "../../../types";
import { CashAccountMapping } from "../validation/cashAccountMapping";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { computeServerHMACSignature } from "./ServerTransferIntakeEngine";
import { CashContainerAdminService } from "./CashContainerAdminService";
import {
  isBranchScopedTellerRole,
  resolveVerifiedAuthorizedBranchIds,
  ServerProfileVerificationError,
  verifyServerEmployeeOperationalProfile
} from "../../rbac/serverEmployeeProfileVerifier";
import { canApproveInternalTransferRole, normalizeRole, TELLER_ROLES } from "../../rbac/operationalProfilePolicy";
import { getHaitiDateString } from "../../../utils/dateUtils";

export interface ServerActorContext {
  uid: string;
  business_id: string;
  role: string;
  name?: string;
  email?: string;
  emailVerified?: boolean;
  branch_id?: string;
}

export interface RequestInternalTransferParams {
  businessId: string;
  sourceType: TransferSourceType;
  sourceId: string;
  destinationType: TransferDestinationType;
  destinationId: string;
  amountCents: number;
  currency: CurrencyCode;
  reason: string;
  notes?: string;
  branchId?: string;
  debitAccountCode?: string;
  debitAccountName?: string;
  creditAccountCode?: string;
  creditAccountName?: string;
  bankReference?: string;
  fundingCategory?: "BANK_WITHDRAWAL" | "INTER_SAFE" | "OWNER_INJECTION" | "TILL_RELIEF";
  /** Gate 23: when true, transfer enters PENDING_RECEIPT and requires explicit destination acceptance before credit/GL. */
  requireDestinationAcceptance?: boolean;
  idempotencyKey?: string;
}

export interface AcceptIncomingTransferParams {
  businessId: string;
  notes?: string;
  idempotencyKey?: string;
}

export interface RejectIncomingTransferParams {
  businessId: string;
  rejectionReason: string;
  idempotencyKey?: string;
}

export interface CancelInternalTransferParams {
  businessId: string;
  cancellationReason: string;
  idempotencyKey?: string;
}

export interface ListVisibleTransfersParams {
  businessId: string;
  status?: string;
  limit?: number;
}

export interface ApproveInternalTransferParams {
  businessId: string;
  approvalNotes?: string;
  idempotencyKey?: string;
}

export interface RejectInternalTransferParams {
  businessId: string;
  rejectionReason: string;
  idempotencyKey?: string;
}

export interface ConfirmInternalTransferReceiptParams {
  businessId: string;
  notes?: string;
  idempotencyKey?: string;
}

export interface RefuseInternalTransferReceiptParams {
  businessId: string;
  reason: string;
  idempotencyKey?: string;
}

export interface ResolveRefusedReceiptParams {
  businessId: string;
  resolutionAction: "REVERSAL_TRANSFER_CREATED" | "RECONCILED_WITH_SUPERVISOR";
  resolutionNotes: string;
  resolutionReference?: string;
  idempotencyKey?: string;
}

export interface FundSafeServerParams {
  businessId: string;
  safeId: string;
  sourceType: "BANK" | "EQUITY_INJECTION" | "SAFE" | "TILL";
  sourceIdentifier: string;
  amountCents: number;
  currency: CurrencyCode;
  referenceNumber?: string;
  reason: string;
  debitAccountCode?: string;
  creditAccountCode?: string;
  autoExecute?: boolean;
  idempotencyKey?: string;
}

export const SUPERVISOR_TRANSFER_ROLES = new Set([
  "MANAGER",
  "OWNER",
  "ADMIN",
  "SUPER_ADMIN"
]);

export const AUTHORIZED_TRANSFER_INITIATOR_ROLES = new Set([
  "TELLER",
  "SENIOR_TELLER",
  "HEAD_TELLER",
  "MASTER_HEAD_TELLER",
  "MANAGER",
  "OWNER",
  "ADMIN",
  "SUPER_ADMIN"
]);

/**
 * FINOPS ERP — ServerInternalTransferEngine (Phase D4-B-2.1)
 *
 * Core transactional backend engine for internal treasury transfers.
 * Enforces:
 * 1. 100% Server authority with Admin SDK.
 * 2. Strict tenant isolation (all actor context derived from authenticated server context).
 * 3. Monetary precision & integer cents validation.
 * 4. Atomic multi-document Firestore transactions (get-then-write).
 * 5. Account 1910 Policy B (funds stay in source during PENDING_APPROVAL; revalidated at execution).
 * 6. Conditional TILL -> TILL transfer rules (8 operational conditions).
 * 7. SAFE -> SAFE cross-approval Manager/Owner Maker-Checker rules.
 * 8. Server-side idempotency lock enforcement via idempotency_keys.
 * 9. Cryptographically signed forensic audit logs (v2_server HMAC).
 */
export function isPendingTransferReservationStatus(status: unknown): boolean {
  const st = String(status || "").trim().toUpperCase();
  return st === "PENDING_APPROVAL" || st === "PENDING" || st === "PENDING_RECEIPT";
}

export function isTerminalTransferStatus(status: unknown): boolean {
  const st = String(status || "").trim().toUpperCase();
  return (
    st === "ACCEPTED" ||
    st === "REJECTED" ||
    st === "CANCELLED" ||
    st === "EXPIRED" ||
    st === "FAILED" ||
    st === "EXECUTED"
  );
}

function getTransferBranchSet(transfer: Partial<InternalTransfer>): Set<string> {
  const branches = new Set<string>();
  const add = (raw: unknown) => {
    const clean = String(raw || "").trim();
    if (clean) branches.add(clean);
  };
  add(transfer.branch_id);
  add((transfer as any).branchId);
  add(transfer.source_branch_id);
  add((transfer as any).sourceBranchId);
  add(transfer.destination_branch_id);
  add((transfer as any).destinationBranchId);
  return branches;
}

function normalizeCanonicalActorRole(rawRole: unknown): string {
  const r = normalizeRole(rawRole) || String(rawRole || "").trim().toUpperCase();
  if (r === "OWNER_ADMIN" || r === "BUSINESS_OWNER") return "OWNER";
  if (r === "ADMINISTRATOR") return "ADMIN";
  return r;
}

function generateTransferReference(nowIso: string): string {
  const compactDate = nowIso.slice(0, 10).replace(/-/g, "");
  const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
  return `TRF-${compactDate}-${rand}`;
}

export class ServerInternalTransferEngine {
  /**
   * Initiates a new internal transfer request (caisse ↔ coffre ↔ banque ↔ apport).
   * - When requireDestinationAcceptance is true (Gate 23): creates status PENDING_RECEIPT with reserved source funds,
   *   resolved destination owner, unique reference, ZERO credit to destination, and ZERO GL entry.
   * - Otherwise (legacy Maker-Checker compatibility): creates status PENDING_APPROVAL.
   */
  public static async requestTransfer(
    params: RequestInternalTransferParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    const firestore = getAdminFirestore();

    // 1. Identity & Tenant Verification
    this.validateActorContext(actor, params.businessId);

    const initiatorRole = (actor.role || "").trim().toUpperCase();
    if (!initiatorRole || !AUTHORIZED_TRANSFER_INITIATOR_ROLES.has(initiatorRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${actor.role || "UNKNOWN"}] n'est pas habilité à initier un transfert interne.`
      );
    }

    let verifiedActorBranchId: string | undefined;
    let verifiedActorEmployeeId: string | undefined;
    try {
      const verifiedActor = await verifyServerEmployeeOperationalProfile({
        adminDb: firestore,
        uid: actor.uid,
        email: actor.email,
        businessId: params.businessId,
        actorBranchId: actor.branch_id,
        claimedBranchId: params.branchId,
        requireBranchScope: true,
        actorRole: initiatorRole,
        isSuperAdmin: initiatorRole === "SUPER_ADMIN",
        capability: "transfer_initiate"
      });
      verifiedActorBranchId = verifiedActor.branchId;
      verifiedActorEmployeeId = verifiedActor.employeeId;
    } catch (err: any) {
      if (err instanceof ServerProfileVerificationError) {
        throw new FinopsException(err.code, err.message);
      }
      throw err;
    }

    const {
      businessId,
      sourceType,
      sourceId,
      destinationType,
      destinationId,
      amountCents,
      currency,
      reason,
      notes,
      branchId,
      idempotencyKey
    } = params;

    // 2. Financial & Structural Payload Validation
    if (!amountCents || typeof amountCents !== "number" || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw new FinopsException(
        "INVALID_TRANSFER_AMOUNT",
        "Le montant du transfert doit être un entier positif strictement supérieur à zéro en centimes."
      );
    }

    if (currency !== "HTG" && currency !== "USD") {
      throw new FinopsException(
        "INVALID_CURRENCY",
        `Devise [${currency}] non supportée. Seules HTG et USD sont autorisées.`
      );
    }

    if (sourceType === destinationType && sourceId === destinationId) {
      throw new FinopsException(
        "SAME_SOURCE_DESTINATION",
        "La source et la destination ne peuvent pas être identiques."
      );
    }

    if (!reason || typeof reason !== "string" || !reason.trim()) {
      throw new FinopsException(
        "MISSING_TRANSFER_REASON",
        "Le motif du transfert est obligatoire."
      );
    }

    const isTellerScoped = initiatorRole !== "SUPER_ADMIN" && isBranchScopedTellerRole(initiatorRole);
    const effectiveBranchId = isTellerScoped
      ? verifiedActorBranchId || actor.branch_id || ""
      : branchId || verifiedActorBranchId || actor.branch_id || "";
    if (isTellerScoped && !effectiveBranchId) {
      throw new FinopsException(
        "MISSING_BRANCH_SCOPE",
        `Aucune succursale assignée au guichetier [${initiatorRole}].`
      );
    }
    const effectiveOperatorId = actor.uid.trim();
    const effectiveOperatorName = (actor.name || actor.email || actor.uid).trim();
    const effectiveOperatorRole = (actor.role || "TELLER").trim().toUpperCase();

    // 3. Transactional Execution for Idempotency & Entity Existence Verification
    return await firestore.runTransaction(async (transaction) => {
      const now = new Date().toISOString();
      const transferId = `trf_int_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const transferRef = firestore.collection("internal_transfers").doc(transferId);

      // Check idempotency lock if key provided
      let idempRef: FirebaseFirestore.DocumentReference | null = null;
      if (idempotencyKey && idempotencyKey.trim()) {
        idempRef = firestore.collection("idempotency_keys").doc(`ik_${businessId}_${idempotencyKey.trim()}`);
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data() || {};
          if (idempData.business_id && idempData.business_id !== businessId) {
            throw new FinopsException(
              "TENANT_ISOLATION_VIOLATION",
              "Violation d'isolation multi-tenant sur la clé d'idempotence."
            );
          }
          if (idempData.status === "COMPLETED" && idempData.result) {
            return idempData.result as InternalTransfer;
          }
          if (idempData.status === "IN_FLIGHT") {
            throw new FinopsException(
              "DUPLICATE_OPERATION_IN_PROGRESS",
              "Une demande de transfert identique est actuellement en cours de traitement."
            );
          }
        }
      }

      // Read Source & Destination Entities
      let sourceName = "Source Inconnue";
      let destName = "Destination Inconnue";
      // Server-authoritative branch IDs resolved strictly from validated DB containers (never trusted blindly from client payload)
      let sourceBranchId = "";
      let destBranchId = "";
      let destinationOwnerId: string | null = null;
      let destinationOwnerName: string | null = null;

      let sourceBalanceCentsForReservationCheck: number | null = null;

      if (sourceType === "TILL") {
        const srcRef = firestore.collection("cash_tills").doc(sourceId);
        const srcSnap = await transaction.get(srcRef);
        if (!srcSnap.exists) {
          throw new FinopsException("ENTITY_NOT_FOUND", `La caisse source [${sourceId}] est introuvable.`);
        }
        const srcData = srcSnap.data() as CashTill;
        if (srcData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Caisse source appartenant à un autre tenant.");
        }
        if (isTellerScoped && srcData.branch_id && srcData.branch_id !== effectiveBranchId) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            `La caisse source [${srcData.id}] appartient à la succursale '${srcData.branch_id}' et non à '${effectiveBranchId}'.`
          );
        }
        if (srcData.currency !== currency) {
          throw new FinopsException(
            "CURRENCY_MISMATCH",
            `La caisse source ${srcData.name} est en ${srcData.currency}, incompatible avec un transfert en ${currency}.`
          );
        }
        if (srcData.status !== "OPEN") {
          throw new FinopsException(
            "SESSION_NOT_ACTIVE",
            `La caisse source ${srcData.name} n'est pas ouverte (statut: ${srcData.status}).`
          );
        }
        // Individual teller roles can only initiate outgoing transfers from their own assigned/active till
        if (["JUNIOR_TELLER", "SENIOR_TELLER", "TELLER"].includes(initiatorRole)) {
          const assignedId = String(srcData.assigned_teller_id || "").trim();
          let activeSessionTellerId = "";
          if (srcData.active_session_id) {
            const sessSnap = await transaction.get(
              firestore.collection("till_sessions").doc(srcData.active_session_id)
            );
            if (sessSnap.exists) {
              activeSessionTellerId = String((sessSnap.data() as TillSession)?.teller_id || "").trim();
            }
          }
          const actorIds = new Set(
            [effectiveOperatorId, verifiedActorEmployeeId].map((v) => String(v || "").trim()).filter(Boolean)
          );
          let ownsSourceTill =
            (assignedId !== "" && actorIds.has(assignedId)) ||
            (assignedId === "" && activeSessionTellerId !== "" && actorIds.has(activeSessionTellerId));

          if (!ownsSourceTill && assignedId) {
            const empSnap = await transaction.get(firestore.collection("employees").doc(assignedId));
            const empData = empSnap.exists ? empSnap.data() : null;
            const linkedUid = String(empData?.firebase_uid || empData?.uid || empData?.userId || "").trim();
            if (linkedUid && actorIds.has(linkedUid)) {
              ownsSourceTill = true;
            }
          }

          if (!ownsSourceTill) {
            throw new FinopsException(
              "TILL_ASSIGNED_TO_ANOTHER_TELLER",
              `Initiation refusée : la caisse source "${srcData.name}" n'est pas affectée à ce caissier.`
            );
          }
        }
        sourceName = srcData.name;
        sourceBranchId = srcData.branch_id || effectiveBranchId;
        sourceBalanceCentsForReservationCheck = Math.round(Number(srcData.balance_cents || 0));
      } else if (sourceType === "SAFE") {
        const srcRef = firestore.collection("branch_safes").doc(sourceId);
        const srcSnap = await transaction.get(srcRef);
        if (!srcSnap.exists) {
          throw new FinopsException("ENTITY_NOT_FOUND", `Le coffre source [${sourceId}] est introuvable.`);
        }
        const srcData = srcSnap.data() as BranchSafe;
        if (srcData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Coffre source appartenant à un autre tenant.");
        }
        if (isTellerScoped && srcData.branch_id && srcData.branch_id !== effectiveBranchId) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            `Le coffre source [${srcData.id}] appartient à la succursale '${srcData.branch_id}' et non à '${effectiveBranchId}'.`
          );
        }
        if (srcData.currency !== currency) {
          throw new FinopsException(
            "CURRENCY_MISMATCH",
            `Le coffre source ${srcData.name} est en ${srcData.currency}, incompatible avec un transfert en ${currency}.`
          );
        }
        if (srcData.status === "LOCKED" || srcData.status === "SUSPENDED") {
          throw new FinopsException(
            "SAFE_NOT_ACTIVE",
            `Le coffre source ${srcData.name} est indisponible (statut: ${srcData.status}).`
          );
        }
        sourceName = srcData.name;
        sourceBranchId = srcData.branch_id || effectiveBranchId;
        sourceBalanceCentsForReservationCheck = Math.round(Number(srcData.balance_cents || 0));
      } else if (sourceType === "BANK") {
        sourceName = "Compte Bancaire Commerical";
      } else if (sourceType === "EQUITY_INJECTION") {
        sourceName = "Apport en Capital / Fonds Propres";
      }

      // Dynamic pending reservation check (prevents double-reservation of source funds under Policy B)
      if (sourceBalanceCentsForReservationCheck !== null) {
        let existingPendingReservedCents = 0;
        const trfCol = firestore.collection("internal_transfers") as any;
        if (typeof trfCol?.where === "function") {
          const pendingSnap = await transaction.get(
            trfCol.where("business_id", "==", businessId).where("source_id", "==", sourceId)
          );
          const pendingDocs = (pendingSnap?.docs || []) as any[];
          for (const d of pendingDocs) {
            const tr = (typeof d.data === "function" ? d.data() : d.data) as Record<string, any> | undefined;
            if (!tr) continue;
            if (tr.source_type && String(tr.source_type).toUpperCase() !== sourceType) continue;
            if (String(tr.currency || "").toUpperCase() !== currency) continue;
            const st = String(tr.status || "").toUpperCase();
            if (isPendingTransferReservationStatus(st)) {
              existingPendingReservedCents += Math.round(Number(tr.amount_cents || 0));
            }
          }
        }
        const availableSourceCents = Math.max(0, sourceBalanceCentsForReservationCheck - existingPendingReservedCents);
        if (amountCents > availableSourceCents) {
          throw new FinopsException(
            "INSUFFICIENT_AVAILABLE_BALANCE",
            `Double réservation bloquée : solde disponible insuffisant sur "${sourceName}" (${(availableSourceCents / 100).toLocaleString()} ${currency} disponible après ${(existingPendingReservedCents / 100).toLocaleString()} ${currency} déjà réservés en attente, ${(amountCents / 100).toLocaleString()} ${currency} requis).`
          );
        }
      }

      if (destinationType === "TILL") {
        const destRef = firestore.collection("cash_tills").doc(destinationId);
        const destSnap = await transaction.get(destRef);
        if (!destSnap.exists) {
          throw new FinopsException("ENTITY_NOT_FOUND", `La caisse destination [${destinationId}] est introuvable.`);
        }
        const destData = destSnap.data() as CashTill;
        if (destData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Caisse destination appartenant à un autre tenant.");
        }
        if (isTellerScoped && destData.branch_id && destData.branch_id !== effectiveBranchId) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            `La caisse destination [${destData.id}] appartient à la succursale '${destData.branch_id}' et non à '${effectiveBranchId}'.`
          );
        }
        if (destData.currency !== currency) {
          throw new FinopsException(
            "CURRENCY_MISMATCH",
            `La caisse destination ${destData.name} est en ${destData.currency}, incompatible avec un transfert en ${currency}.`
          );
        }
        if (destData.status !== "OPEN") {
          throw new FinopsException(
            "SESSION_NOT_ACTIVE",
            `La caisse destination ${destData.name} n'est pas ouverte (statut: ${destData.status}).`
          );
        }
        destName = destData.name;
        destBranchId = destData.branch_id || effectiveBranchId;
        const assignedTellerId = String(destData.assigned_teller_id || "").trim();
        if (!assignedTellerId) {
          throw new FinopsException(
            "DESTINATION_TILL_UNASSIGNED",
            `Création refusée : la caisse destinataire "${destData.name}" n'a aucun caissier affecté (assigned_teller_id requis).`
          );
        }
        const hasValidActiveAssignment = await CashContainerAdminService.verifyActiveAssignedTellerRecord({
          adminDb: firestore,
          businessId,
          assignedTellerId
        });
        if (!hasValidActiveAssignment) {
          throw new FinopsException(
            "DESTINATION_TILL_UNASSIGNED",
            `Création refusée : l'affectation caissier (${assignedTellerId}) de la caisse "${destData.name}" est inactive ou introuvable dans cette entreprise.`
          );
        }
        destinationOwnerId = assignedTellerId;
        destinationOwnerName = String(destData.assigned_teller_name || "").trim() || null;
      } else if (destinationType === "SAFE") {
        const destRef = firestore.collection("branch_safes").doc(destinationId);
        const destSnap = await transaction.get(destRef);
        if (!destSnap.exists) {
          throw new FinopsException("ENTITY_NOT_FOUND", `Le coffre destination [${destinationId}] est introuvable.`);
        }
        const destData = destSnap.data() as BranchSafe;
        if (destData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Coffre destination appartenant à un autre tenant.");
        }
        if (isTellerScoped && destData.branch_id && destData.branch_id !== effectiveBranchId) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            `Le coffre destination [${destData.id}] appartient à la succursale '${destData.branch_id}' et non à '${effectiveBranchId}'.`
          );
        }
        if (destData.currency !== currency) {
          throw new FinopsException(
            "CURRENCY_MISMATCH",
            `Le coffre destination ${destData.name} est en ${destData.currency}, incompatible avec un transfert en ${currency}.`
          );
        }
        if (destData.status === "LOCKED" || destData.status === "SUSPENDED") {
          throw new FinopsException(
            "SAFE_NOT_ACTIVE",
            `Le coffre destination ${destData.name} est indisponible (statut: ${destData.status}).`
          );
        }
        destName = destData.name;
        destBranchId = destData.branch_id || effectiveBranchId;
        destinationOwnerId = String(destData.manager_id || "").trim() || null;
        destinationOwnerName = String(destData.manager_name || "").trim() || null;
      } else if (destinationType === "BANK") {
        destName = "Compte Bancaire Commercial";
      }

      const resolvedSourceBranchId = (sourceBranchId || destBranchId || effectiveBranchId).trim();
      const resolvedDestinationBranchId = (destBranchId || sourceBranchId || effectiveBranchId).trim();
      // Backward-compatibility primary branch_id: source branch first, then destination branch (for external BANK/EQUITY_INJECTION sources).
      const resolvedTransferBranchId = resolvedSourceBranchId || resolvedDestinationBranchId;
      if (!resolvedTransferBranchId) {
        throw new FinopsException(
          "MISSING_BRANCH_SCOPE",
          "L'identifiant de succursale (branch_id) est obligatoire pour enregistrer un transfert interne."
        );
      }

      // Default accounts resolution
      const defaultDebit =
        params.debitAccountCode ||
        (destinationType === "SAFE"
          ? currency === "HTG"
            ? "1015"
            : "1025"
          : currency === "HTG"
          ? "1010"
          : "1020");

      const defaultCredit =
        params.creditAccountCode ||
        (sourceType === "BANK"
          ? currency === "HTG"
            ? "1110"
            : "1120"
          : sourceType === "EQUITY_INJECTION"
          ? "3010"
          : sourceType === "SAFE"
          ? currency === "HTG"
            ? "1015"
            : "1025"
          : currency === "HTG"
          ? "1010"
          : "1020");

      const isDestinationAcceptanceMode = params.requireDestinationAcceptance === true;
      const transferReference = generateTransferReference(now);
      const initialStatus = isDestinationAcceptanceMode ? "PENDING_RECEIPT" : "PENDING_APPROVAL";
      const lifecycleHistory: InternalTransferLifecycleEvent[] = [
        {
          from_status: "NONE",
          to_status: "DRAFT",
          event_type: "TRANSFER_CREATED",
          actor_id: effectiveOperatorId,
          actor_name: effectiveOperatorName,
          actor_role: effectiveOperatorRole,
          timestamp: now,
          reference: transferReference
        },
        {
          from_status: "DRAFT",
          to_status: initialStatus,
          event_type: "TRANSFER_SUBMITTED",
          actor_id: effectiveOperatorId,
          actor_name: effectiveOperatorName,
          actor_role: effectiveOperatorRole,
          timestamp: now,
          reason: reason.trim(),
          reference: transferReference
        }
      ];

      const transferRecord: InternalTransfer = {
        id: transferId,
        reference: transferReference,
        business_id: businessId,
        branch_id: resolvedTransferBranchId,
        source_branch_id: resolvedSourceBranchId,
        destination_branch_id: resolvedDestinationBranchId,
        source_type: sourceType,
        source_id: sourceId,
        source_name: sourceName,
        destination_type: destinationType,
        destination_id: destinationId,
        destination_name: destName,
        amount_cents: amountCents,
        currency,
        status: initialStatus,
        workflow_mode: isDestinationAcceptanceMode ? "DESTINATION_ACCEPTANCE" : "LEGACY_MAKER_CHECKER",
        destination_owner_id: destinationOwnerId,
        destination_owner_name: destinationOwnerName,
        source_reserved_cents: sourceBalanceCentsForReservationCheck !== null ? amountCents : 0,
        reservation_status: sourceBalanceCentsForReservationCheck !== null ? "RESERVED" : "NONE",
        initiator_id: effectiveOperatorId,
        initiator_name: effectiveOperatorName,
        initiator_role: effectiveOperatorRole,
        description: reason.trim() + (notes ? ` (${notes.trim()})` : ""),
        created_at: now,
        lifecycle_history: lifecycleHistory,
        debit_account_code: defaultDebit,
        debit_account_name: params.debitAccountName || (destinationType === "SAFE" ? `Coffre ${currency}` : `Caisse ${currency}`),
        credit_account_code: defaultCredit,
        credit_account_name: params.creditAccountName || sourceName,
        ...(isDestinationAcceptanceMode ? { receipt_status: "PENDING_RECEIPT" } : {}),
        ...(params.bankReference !== undefined ? { bank_reference: params.bankReference } : {}),
        ...(params.fundingCategory !== undefined ? { funding_category: params.fundingCategory } : {})
      };

      // Cryptographically signed Forensic Log (v2_server)
      const logId = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const logPayload = {
        id: logId,
        business_id: businessId,
        action: "INTERNAL_TRANSFER_INITIATED",
        actorId: effectiveOperatorId,
        timestamp: now,
        details: `Initiation de demande de transfert [${transferReference}] de ${sourceName} vers ${destName} pour ${(amountCents / 100).toLocaleString()} ${currency} (${initialStatus}).`,
        afterState: {
          transferId,
          reference: transferReference,
          status: initialStatus,
          workflowMode: transferRecord.workflow_mode,
          reservationStatus: transferRecord.reservation_status,
          amountCents,
          currency
        },
        keyVersion: "v2_server"
      };
      const signature = computeServerHMACSignature(logPayload);

      const forensicLogRecord = {
        id: logId,
        business_id: businessId,
        actorId: effectiveOperatorId,
        userName: effectiveOperatorName,
        userRole: effectiveOperatorRole,
        action: "INTERNAL_TRANSFER_INITIATED",
        details: logPayload.details,
        afterState: logPayload.afterState,
        keyVersion: "v2_server",
        timestamp: now,
        signature
      };

      // Atomic Writes
      transaction.set(transferRef, transferRecord);
      transaction.set(firestore.collection("forensic_logs").doc(logId), forensicLogRecord);

      if (idempRef) {
        transaction.set(idempRef, {
          id: `ik_${businessId}_${idempotencyKey?.trim()}`,
          business_id: businessId,
          status: "COMPLETED",
          result: transferRecord,
          created_at: now
        });
      }

      return transferRecord;
    });
  }

  /**
   * Approves and executes an internal transfer with STRICT MAKER-CHECKER and atomic mutations.
   * Revalidates source balances, till session states, posts GL entries, and updates balances.
   */
  public static async approveTransfer(
    transferId: string,
    params: ApproveInternalTransferParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    const firestore = getAdminFirestore();

    // 1. Identity & Tenant Verification
    this.validateActorContext(actor, params.businessId);

    const { businessId, approvalNotes, idempotencyKey } = params;

    // Role Permission Check (P2 Strict Policy: NO teller role may approve or reject internal transfers)
    const rawRole = (actor.role || "").trim().toUpperCase();
    const normalizedRole =
      rawRole === "OWNER_ADMIN" || rawRole === "BUSINESS_OWNER"
        ? "OWNER"
        : rawRole === "ADMINISTRATOR"
        ? "ADMIN"
        : rawRole;
    if (TELLER_ROLES.has(normalizedRole) || !canApproveInternalTransferRole(normalizedRole) || !SUPERVISOR_TRANSFER_ROLES.has(normalizedRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${actor.role}] n'est pas habilité à approuver les transferts de trésorerie.`
      );
    }

    let verifiedApproverBranchId: string | undefined;
    try {
      const verifiedActor = await verifyServerEmployeeOperationalProfile({
        adminDb: firestore,
        uid: actor.uid,
        email: actor.email,
        businessId,
        actorBranchId: actor.branch_id,
        actorRole: normalizedRole,
        isSuperAdmin: normalizedRole === "SUPER_ADMIN",
        capability: "transfer_approve"
      });
      verifiedApproverBranchId = verifiedActor.branchId;
    } catch (err: any) {
      if (err instanceof ServerProfileVerificationError) {
        throw new FinopsException(err.code, err.message);
      }
      throw err;
    }
    const effectiveApproverBranchId = String(verifiedApproverBranchId || actor.branch_id || "").trim();

    if (!transferId || typeof transferId !== "string" || !transferId.trim()) {
      throw new FinopsException("INVALID_TRANSFER_ID", "L'identifiant du transfert est obligatoire.");
    }

    const effectiveApproverId = actor.uid.trim();
    const effectiveApproverName = (actor.name || actor.email || actor.uid).trim();

    // 2. Transactional Execution for Read-Validate-Write Atomic Lifecycle
    return await firestore.runTransaction(async (transaction) => {
      const now = new Date().toISOString();
      const transferRef = firestore.collection("internal_transfers").doc(transferId.trim());

      // Read Transfer & Idempotency Lock
      let idempRef: FirebaseFirestore.DocumentReference | null = null;
      if (idempotencyKey && idempotencyKey.trim()) {
        idempRef = firestore.collection("idempotency_keys").doc(`ik_${businessId}_approve_${idempotencyKey.trim()}`);
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data() || {};
          if (idempData.business_id && idempData.business_id !== businessId) {
            throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant sur le verrou d'idempotence.");
          }
          if (idempData.status === "COMPLETED" && idempData.result) {
            return idempData.result as InternalTransfer;
          }
          if (idempData.status === "IN_FLIGHT") {
            throw new FinopsException("DUPLICATE_OPERATION_IN_PROGRESS", "L'approbation de ce transfert est déjà en cours de traitement.");
          }
        }
      }

      const transferSnap = await transaction.get(transferRef);
      if (!transferSnap.exists) {
        throw new FinopsException("TRANSFER_NOT_FOUND", `Le transfert [${transferId}] est introuvable.`);
      }

      const transfer = transferSnap.data() as InternalTransfer;

      if (transfer.business_id !== businessId) {
        throw new FinopsException(
          "TENANT_ISOLATION_VIOLATION",
          `Le transfert [${transferId}] n'appartient pas à l'entreprise [${businessId}].`
        );
      }

      if (transfer.status === "EXECUTED" || transfer.status === "ACCEPTED" || transfer.status === "REJECTED") {
        throw new FinopsException(
          "TRANSFER_ALREADY_FINALIZED",
          `Le transfert [${transferId}] est déjà finalisé (statut actuel : ${transfer.status}).`
        );
      }

      if (transfer.status === "PENDING_RECEIPT" || transfer.workflow_mode === "DESTINATION_ACCEPTANCE") {
        throw new FinopsException(
          "USE_DESTINATION_DECISION_ENDPOINT",
          `Le transfert [${transfer.reference || transferId}] requiert l'acceptation explicite du responsable de la destination (statut : PENDING_RECEIPT).`
        );
      }

      if (transfer.status !== "PENDING_APPROVAL") {
        throw new FinopsException(
          "INVALID_TRANSFER_STATUS",
          `Le transfert [${transferId}] est dans le statut '${transfer.status}' et ne peut pas être approuvé.`
        );
      }

      // 3. STRICT MAKER-CHECKER ENFORCEMENT
      if (transfer.initiator_id === effectiveApproverId) {
        throw new FinopsException(
          "MAKER_CHECKER_VIOLATION",
          "Séparation des tâches (Maker-Checker) : L'initiateur du transfert ne peut pas approuver sa propre transaction."
        );
      }

      // 3b. MANAGER BRANCH-SCOPE ENFORCEMENT (Fail-Closed)
      if (normalizedRole === "MANAGER") {
        const approverBranch = effectiveApproverBranchId;
        const transferBranch = String(transfer.branch_id || (transfer as any).branchId || "").trim();
        if (!approverBranch || (transferBranch && approverBranch !== transferBranch)) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            `Un Manager ne peut approuver que les transferts de sa succursale (${approverBranch || "NON_DEFINIE"} != ${transferBranch || "INCONNUE"}).`
          );
        }
      }

      // SAFE -> SAFE Policy Validation (Manager / Owner cross-approval)
      if (transfer.source_type === "SAFE" && transfer.destination_type === "SAFE") {
        const initRole = (transfer.initiator_role || "").trim().toUpperCase();
        if (initRole === "MANAGER" && !["MANAGER", "OWNER", "SUPER_ADMIN", "ADMIN"].includes(normalizedRole)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            "Un transfert de coffre à coffre initié par un Manager nécessite l'approbation d'un autre Manager ou d'un Owner."
          );
        }
        if (initRole === "OWNER" && !["OWNER", "SUPER_ADMIN"].includes(normalizedRole)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            "Un transfert de coffre à coffre initié par un Owner nécessite l'approbation d'un autre Owner ou d'un Super Admin."
          );
        }
      }

      // 4. READ SOURCE & DESTINATION ENTITIES FOR BALANCE REVALIDATION
      let sourceRef: FirebaseFirestore.DocumentReference | null = null;
      let destRef: FirebaseFirestore.DocumentReference | null = null;
      let sourceTillData: CashTill | null = null;
      let sourceSafeData: BranchSafe | null = null;
      let destTillData: CashTill | null = null;
      let destSafeData: BranchSafe | null = null;

      if (transfer.source_type === "TILL") {
        sourceRef = firestore.collection("cash_tills").doc(transfer.source_id);
        const srcSnap = await transaction.get(sourceRef);
        if (!srcSnap.exists) {
          throw new FinopsException("ENTITY_NOT_FOUND", `La caisse source [${transfer.source_id}] est introuvable.`);
        }
        sourceTillData = srcSnap.data() as CashTill;
        if (sourceTillData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Caisse source appartenant à un autre tenant.");
        }
      } else if (transfer.source_type === "SAFE") {
        sourceRef = firestore.collection("branch_safes").doc(transfer.source_id);
        const srcSnap = await transaction.get(sourceRef);
        if (!srcSnap.exists) {
          throw new FinopsException("ENTITY_NOT_FOUND", `Le coffre source [${transfer.source_id}] est introuvable.`);
        }
        sourceSafeData = srcSnap.data() as BranchSafe;
        if (sourceSafeData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Coffre source appartenant à un autre tenant.");
        }
      }

      if (transfer.destination_type === "TILL") {
        destRef = firestore.collection("cash_tills").doc(transfer.destination_id);
        const destSnap = await transaction.get(destRef);
        if (!destSnap.exists) {
          throw new FinopsException("ENTITY_NOT_FOUND", `La caisse destination [${transfer.destination_id}] est introuvable.`);
        }
        destTillData = destSnap.data() as CashTill;
        if (destTillData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Caisse destination appartenant à un autre tenant.");
        }
      } else if (transfer.destination_type === "SAFE") {
        destRef = firestore.collection("branch_safes").doc(transfer.destination_id);
        const destSnap = await transaction.get(destRef);
        if (!destSnap.exists) {
          throw new FinopsException("ENTITY_NOT_FOUND", `Le coffre destination [${transfer.destination_id}] est introuvable.`);
        }
        destSafeData = destSnap.data() as BranchSafe;
        if (destSafeData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Coffre destination appartenant à un autre tenant.");
        }
      }

      // 4b. Verify container-level branch isolation for MANAGER even on legacy transfers missing branch_id
      if (normalizedRole === "MANAGER") {
        const containerBranch = String(
          transfer.branch_id ||
            (transfer as any).branchId ||
            destTillData?.branch_id ||
            sourceSafeData?.branch_id ||
            sourceTillData?.branch_id ||
            destSafeData?.branch_id ||
            ""
        ).trim();
        if (!effectiveApproverBranchId || (containerBranch && effectiveApproverBranchId !== containerBranch)) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            `Un Manager ne peut approuver que les transferts de sa succursale (${effectiveApproverBranchId || "NON_DEFINIE"} != ${containerBranch || "INCONNUE"}).`
          );
        }
      }

      // Read Active Sessions if Tills are involved
      let sourceSessionRef: FirebaseFirestore.DocumentReference | null = null;
      let destSessionRef: FirebaseFirestore.DocumentReference | null = null;
      let sourceSessionData: TillSession | null = null;
      let destSessionData: TillSession | null = null;

      if (sourceTillData && sourceTillData.active_session_id) {
        sourceSessionRef = firestore.collection("till_sessions").doc(sourceTillData.active_session_id);
        const sessSnap = await transaction.get(sourceSessionRef);
        if (sessSnap.exists) sourceSessionData = sessSnap.data() as TillSession;
      }

      if (destTillData && destTillData.active_session_id) {
        destSessionRef = firestore.collection("till_sessions").doc(destTillData.active_session_id);
        const sessSnap = await transaction.get(destSessionRef);
        if (sessSnap.exists) destSessionData = sessSnap.data() as TillSession;
      }

      // 5. ENFORCE CONTAINER STATUS & CURRENCY RULES FOR ALL TRANSFER TYPES (STT, TTS, STS, TTT)
      if (sourceTillData) {
        if (sourceTillData.currency !== transfer.currency) {
          throw new FinopsException(
            "CURRENCY_MISMATCH",
            `Incohérence de devise sur la caisse source (${sourceTillData.currency} != ${transfer.currency}).`
          );
        }
        if (sourceTillData.status !== "OPEN" || (sourceTillData.active_session_id && sourceSessionData && sourceSessionData.status !== "ACTIVE")) {
          throw new FinopsException(
            "SESSION_NOT_ACTIVE",
            `La caisse source [${sourceTillData.name}] doit être ouverte avec une session active pour exécuter ce transfert.`
          );
        }
      }
      if (destTillData) {
        if (destTillData.currency !== transfer.currency) {
          throw new FinopsException(
            "CURRENCY_MISMATCH",
            `Incohérence de devise sur la caisse destination (${destTillData.currency} != ${transfer.currency}).`
          );
        }
        if (destTillData.status !== "OPEN" || (destTillData.active_session_id && destSessionData && destSessionData.status !== "ACTIVE")) {
          throw new FinopsException(
            "SESSION_NOT_ACTIVE",
            `La caisse destination [${destTillData.name}] doit être ouverte avec une session active pour exécuter ce transfert.`
          );
        }
      }
      if (sourceSafeData) {
        if (sourceSafeData.currency !== transfer.currency) {
          throw new FinopsException(
            "CURRENCY_MISMATCH",
            `Incohérence de devise sur le coffre source (${sourceSafeData.currency} != ${transfer.currency}).`
          );
        }
        if (sourceSafeData.status === "LOCKED" || sourceSafeData.status === "SUSPENDED") {
          throw new FinopsException(
            "SAFE_NOT_ACTIVE",
            `Le coffre source [${sourceSafeData.name}] est verrouillé ou suspendu.`
          );
        }
      }
      if (destSafeData) {
        if (destSafeData.currency !== transfer.currency) {
          throw new FinopsException(
            "CURRENCY_MISMATCH",
            `Incohérence de devise sur le coffre destination (${destSafeData.currency} != ${transfer.currency}).`
          );
        }
        if (destSafeData.status === "LOCKED" || destSafeData.status === "SUSPENDED") {
          throw new FinopsException(
            "SAFE_NOT_ACTIVE",
            `Le coffre destination [${destSafeData.name}] est verrouillé ou suspendu.`
          );
        }
      }

      // 5b. ENFORCE TILL -> TILL CONDITIONAL RULES (8 Conditions)
      if (transfer.source_type === "TILL" && transfer.destination_type === "TILL") {
        if (!sourceTillData || !destTillData) {
          throw new FinopsException("ENTITY_NOT_FOUND", "Caisses source ou destination introuvables.");
        }
        // 1. Same tenant (verified above)
        // 2. Same branch
        if (sourceTillData.branch_id !== destTillData.branch_id) {
          throw new FinopsException(
            "BRANCH_MISMATCH",
            `Les transferts directs caisse à caisse doivent être dans la même succursale. Source: [${sourceTillData.branch_id}], Dest: [${destTillData.branch_id}].`
          );
        }
        // 3. Same currency
        if (sourceTillData.currency !== destTillData.currency || sourceTillData.currency !== transfer.currency) {
          throw new FinopsException(
            "CURRENCY_MISMATCH",
            `Incohérence de devise caisse à caisse : Source (${sourceTillData.currency}), Dest (${destTillData.currency}), Transfert (${transfer.currency}).`
          );
        }
        // 4. Source session active
        if (sourceTillData.status !== "OPEN" || !sourceSessionData || sourceSessionData.status !== "ACTIVE") {
          throw new FinopsException(
            "SESSION_NOT_ACTIVE",
            `La caisse source [${sourceTillData.name}] n'a pas de session active ouverte.`
          );
        }
        // 5. Dest session active
        if (destTillData.status !== "OPEN" || !destSessionData || destSessionData.status !== "ACTIVE") {
          throw new FinopsException(
            "SESSION_NOT_ACTIVE",
            `La caisse destination [${destTillData.name}] n'a pas de session active ouverte.`
          );
        }
        // 6. Sufficient balance (revalidated below)
        // 7. Maker-checker strict (verified above)
        // 8. Supervisor role (verified above)
      }

      // 6. REVALIDATE AVAILABLE SOURCE BALANCE (IN TRANSACTION)
      if (sourceTillData) {
        if (sourceTillData.balance_cents < transfer.amount_cents) {
          throw new FinopsException(
            "INSUFFICIENT_FUNDS",
            `Solde insuffisant dans la caisse source "${sourceTillData.name}" (${(sourceTillData.balance_cents / 100).toLocaleString()} ${transfer.currency} disponible, ${(transfer.amount_cents / 100).toLocaleString()} ${transfer.currency} requis).`
          );
        }
      } else if (sourceSafeData) {
        if (sourceSafeData.balance_cents < transfer.amount_cents) {
          throw new FinopsException(
            "INSUFFICIENT_FUNDS",
            `Solde insuffisant dans le coffre source "${sourceSafeData.name}" (${(sourceSafeData.balance_cents / 100).toLocaleString()} ${transfer.currency} disponible, ${(transfer.amount_cents / 100).toLocaleString()} ${transfer.currency} requis).`
          );
        }
      }

      // 7. CALCULATE NEW BALANCES & WRITE PREPARATION
      const correlationId = `corr_xfer_${transfer.id}_${Date.now()}`;
      const glTxId = `gl_xfer_${transfer.id}`;

      const debitAccount = transfer.debit_account_code || (transfer.destination_type === "SAFE" ? (transfer.currency === "HTG" ? "1015" : "1025") : (transfer.currency === "HTG" ? "1010" : "1020"));
      const creditAccount = transfer.credit_account_code || (transfer.source_type === "SAFE" ? (transfer.currency === "HTG" ? "1015" : "1025") : (transfer.currency === "HTG" ? "1010" : "1020"));

      // 7a. Balance Updates & Active Session Running Totals Sync
      if (sourceTillData && sourceRef) {
        const updatedSourceTill: CashTill = {
          ...sourceTillData,
          balance_cents: sourceTillData.balance_cents - transfer.amount_cents,
          updated_at: now
        };
        transaction.set(sourceRef, updatedSourceTill, { merge: true });
        if (sourceSessionRef && sourceSessionData && sourceSessionData.status === "ACTIVE") {
          const prevIn = Math.round(Number(sourceSessionData.total_inflows_cents || 0));
          const prevOut = Math.round(Number(sourceSessionData.total_outflows_cents || 0));
          const nextOut = prevOut + transfer.amount_cents;
          const openingBal = Math.round(Number(sourceSessionData.opening_balance_cents || 0));
          transaction.set(
            sourceSessionRef,
            {
              total_inflows_cents: prevIn,
              total_outflows_cents: nextOut,
              expected_closing_cents: openingBal + prevIn - nextOut,
              updated_at: now
            },
            { merge: true }
          );
        }
      } else if (sourceSafeData && sourceRef) {
        const updatedSourceSafe: BranchSafe = {
          ...sourceSafeData,
          balance_cents: sourceSafeData.balance_cents - transfer.amount_cents,
          updated_at: now
        };
        transaction.set(sourceRef, updatedSourceSafe, { merge: true });
      }

      if (destTillData && destRef) {
        const updatedDestTill: CashTill = {
          ...destTillData,
          balance_cents: destTillData.balance_cents + transfer.amount_cents,
          updated_at: now
        };
        transaction.set(destRef, updatedDestTill, { merge: true });
        if (destSessionRef && destSessionData && destSessionData.status === "ACTIVE") {
          const prevIn = Math.round(Number(destSessionData.total_inflows_cents || 0));
          const prevOut = Math.round(Number(destSessionData.total_outflows_cents || 0));
          const nextIn = prevIn + transfer.amount_cents;
          const openingBal = Math.round(Number(destSessionData.opening_balance_cents || 0));
          transaction.set(
            destSessionRef,
            {
              total_inflows_cents: nextIn,
              total_outflows_cents: prevOut,
              expected_closing_cents: openingBal + nextIn - prevOut,
              updated_at: now
            },
            { merge: true }
          );
        }
      } else if (destSafeData && destRef) {
        const updatedDestSafe: BranchSafe = {
          ...destSafeData,
          balance_cents: destSafeData.balance_cents + transfer.amount_cents,
          updated_at: now
        };
        transaction.set(destRef, updatedDestSafe, { merge: true });
      }

      // 7b. General Ledger Transaction Entry
      const resolvedGlBranchId =
        transfer.branch_id ||
        sourceTillData?.branch_id ||
        sourceSafeData?.branch_id ||
        destTillData?.branch_id ||
        destSafeData?.branch_id ||
        actor.branch_id ||
        "";
      if (!resolvedGlBranchId) {
        throw new FinopsException(
          "MISSING_BRANCH_SCOPE",
          "L'identifiant de succursale (branch_id) est obligatoire pour comptabiliser un transfert interne."
        );
      }

      const ledgerTx: LedgerTransaction = {
        id: glTxId,
        businessId,
        business_id: businessId,
        branchId: resolvedGlBranchId,
        branch_id: resolvedGlBranchId,
        departmentId: "treasury",
        department_id: "treasury",
        date: getHaitiDateString(new Date(now)),
        description: `[TRANSFERT INTERNE EXÉCUTÉ] ${transfer.source_name} ➔ ${transfer.destination_name}`,
        amount: transfer.amount_cents / 100,
        amount_cents: transfer.amount_cents,
        currency: transfer.currency,
        type: "TRANSFER" as any,
        category: transfer.funding_category || "INTERNAL_TRANSFER",
        status: "POSTED",
        debit_account: debitAccount,
        credit_account: creditAccount,
        debit_account_code: debitAccount,
        credit_account_code: creditAccount,
        debit: transfer.amount_cents / 100,
        credit: transfer.amount_cents / 100,
        debit_cents: transfer.amount_cents,
        credit_cents: transfer.amount_cents,
        debit_amount_cents: transfer.amount_cents,
        credit_amount_cents: transfer.amount_cents,
        source: "SYSTEM",
        signerId: effectiveApproverId,
        createdBy: effectiveApproverName,
        referenceTransactionId: transfer.id,
        isImmutable: true,
        metadata: {
          transferId: transfer.id,
          correlationId,
          sourceType: transfer.source_type,
          sourceId: transfer.source_id,
          destinationType: transfer.destination_type,
          destinationId: transfer.destination_id,
          ...(sourceTillData ? { tillId: sourceTillData.id } : destTillData ? { tillId: destTillData.id } : {}),
          ...(sourceSafeData ? { safeId: sourceSafeData.id } : destSafeData ? { safeId: destSafeData.id } : {}),
          initiatorId: transfer.initiator_id,
          approverId: effectiveApproverId,
          executedAt: now
        }
      };

      // 7c. Updated Internal Transfer Record
      // Strict separation between accounting status (EXECUTED) and physical receipt status:
      // SAFE -> TILL transfers explicitly enter PENDING_RECEIPT for destination teller confirmation.
      const requiresTillReceipt =
        transfer.source_type === "SAFE" && transfer.destination_type === "TILL";
      const receiptHistoryEntry: InternalTransferReceiptEvent[] = requiresTillReceipt
        ? [
            ...(Array.isArray(transfer.receipt_history) ? transfer.receipt_history : []),
            {
              event_type: "EXECUTED_AWAITING_RECEIPT",
              actor_id: effectiveApproverId,
              actor_name: effectiveApproverName,
              actor_role: normalizedRole,
              timestamp: now
            }
          ]
        : Array.isArray(transfer.receipt_history)
        ? transfer.receipt_history
        : [];

      const updatedTransfer: InternalTransfer = {
        ...transfer,
        status: "EXECUTED",
        approver_id: effectiveApproverId,
        approver_name: effectiveApproverName,
        executed_by_id: effectiveApproverId,
        executed_by_name: effectiveApproverName,
        approved_at: now,
        executed_at: now,
        gl_transaction_id: glTxId,
        receipt_status: requiresTillReceipt ? "PENDING_RECEIPT" : "NOT_REQUIRED",
        ...(receiptHistoryEntry.length > 0 ? { receipt_history: receiptHistoryEntry } : {})
      };

      // 7d. Forensic Audit Log (v2_server)
      const logId = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const logPayload = {
        id: logId,
        business_id: businessId,
        action: "INTERNAL_TRANSFER_APPROVED_AND_EXECUTED",
        actorId: effectiveApproverId,
        timestamp: now,
        details: `Approbation et exécution du transfert ${transfer.id} de ${transfer.source_name} vers ${transfer.destination_name} (${(transfer.amount_cents / 100).toLocaleString()} ${transfer.currency}).`,
        beforeState: { status: transfer.status },
        afterState: {
          status: "EXECUTED",
          receipt_status: updatedTransfer.receipt_status,
          approverId: effectiveApproverId,
          glTxId,
          correlationId
        },
        keyVersion: "v2_server"
      };
      const signature = computeServerHMACSignature(logPayload);

      const forensicLogRecord = {
        id: logId,
        business_id: businessId,
        actorId: effectiveApproverId,
        userName: effectiveApproverName,
        userRole: normalizedRole,
        action: "INTERNAL_TRANSFER_APPROVED_AND_EXECUTED",
        details: logPayload.details,
        beforeState: logPayload.beforeState,
        afterState: logPayload.afterState,
        keyVersion: "v2_server",
        timestamp: now,
        signature
      };

      // 7e. Event Outbox Document
      const outboxEvent = {
        eventId: `evt_xfer_${transfer.id}`,
        correlationId,
        businessId,
        module: "TREASURY_CASH",
        aggregate: "InternalTransfer",
        type: "CASH_INTERNAL_TRANSFER_EXECUTED",
        eventType: "CASH_INTERNAL_TRANSFER_EXECUTED",
        source: "ServerInternalTransferEngine",
        payload: {
          transferId: transfer.id,
          sourceId: transfer.source_id,
          destinationId: transfer.destination_id,
          amountCents: transfer.amount_cents,
          currency: transfer.currency,
          approverId: effectiveApproverId,
          businessId
        },
        version: "1.0.0",
        status: "PENDING",
        timestamp: now
      };

      // ATOMIC TRANSACTION WRITES
      transaction.set(transferRef, updatedTransfer, { merge: true });
      transaction.set(firestore.collection("ledger_transactions").doc(glTxId), ledgerTx);
      transaction.set(firestore.collection("forensic_logs").doc(logId), forensicLogRecord);
      transaction.set(firestore.collection("event_outbox").doc(outboxEvent.eventId), outboxEvent);

      if (idempRef) {
        transaction.set(idempRef, {
          id: `ik_${businessId}_approve_${idempotencyKey?.trim()}`,
          business_id: businessId,
          status: "COMPLETED",
          result: updatedTransfer,
          created_at: now
        });
      }

      return updatedTransfer;
    });
  }

  /**
   * Rejects an internal transfer with mandatory rejection reason and Maker-Checker validation.
   */
  public static async rejectTransfer(
    transferId: string,
    params: RejectInternalTransferParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    const firestore = getAdminFirestore();

    // 1. Identity & Tenant Verification
    this.validateActorContext(actor, params.businessId);

    const { businessId, rejectionReason, idempotencyKey } = params;

    const rawRole = (actor.role || "").trim().toUpperCase();
    const normalizedRole =
      rawRole === "OWNER_ADMIN" || rawRole === "BUSINESS_OWNER"
        ? "OWNER"
        : rawRole === "ADMINISTRATOR"
        ? "ADMIN"
        : rawRole;
    if (TELLER_ROLES.has(normalizedRole) || !canApproveInternalTransferRole(normalizedRole) || !SUPERVISOR_TRANSFER_ROLES.has(normalizedRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${actor.role}] n'est pas habilité à rejeter les transferts de trésorerie.`
      );
    }

    let verifiedApproverBranchId: string | undefined;
    try {
      const verifiedActor = await verifyServerEmployeeOperationalProfile({
        adminDb: firestore,
        uid: actor.uid,
        email: actor.email,
        businessId,
        actorBranchId: actor.branch_id,
        actorRole: normalizedRole,
        isSuperAdmin: normalizedRole === "SUPER_ADMIN",
        capability: "transfer_approve"
      });
      verifiedApproverBranchId = verifiedActor.branchId;
    } catch (err: any) {
      if (err instanceof ServerProfileVerificationError) {
        throw new FinopsException(err.code, err.message);
      }
      throw err;
    }
    const effectiveApproverBranchId = String(verifiedApproverBranchId || actor.branch_id || "").trim();

    if (!rejectionReason || typeof rejectionReason !== "string" || rejectionReason.trim().length < 5) {
      throw new FinopsException(
        "REJECTION_REASON_REQUIRED",
        "Un motif de rejet d'au moins 5 caractères est obligatoire pour refuser un transfert."
      );
    }

    const effectiveApproverId = actor.uid.trim();
    const effectiveApproverName = (actor.name || actor.email || actor.uid).trim();

    return await firestore.runTransaction(async (transaction) => {
      const now = new Date().toISOString();
      const transferRef = firestore.collection("internal_transfers").doc(transferId.trim());

      // Check idempotency lock if key provided
      let idempRef: FirebaseFirestore.DocumentReference | null = null;
      if (idempotencyKey && idempotencyKey.trim()) {
        idempRef = firestore.collection("idempotency_keys").doc(`ik_${businessId}_reject_${idempotencyKey.trim()}`);
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data() || {};
          if (idempData.business_id && idempData.business_id !== businessId) {
            throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant sur le verrou d'idempotence.");
          }
          if (idempData.status === "COMPLETED" && idempData.result) {
            return idempData.result as InternalTransfer;
          }
          if (idempData.status === "IN_FLIGHT") {
            throw new FinopsException("DUPLICATE_OPERATION_IN_PROGRESS", "Le rejet de ce transfert est déjà en cours de traitement.");
          }
        }
      }

      const transferSnap = await transaction.get(transferRef);
      if (!transferSnap.exists) {
        throw new FinopsException("TRANSFER_NOT_FOUND", `Le transfert [${transferId}] est introuvable.`);
      }

      const transfer = transferSnap.data() as InternalTransfer;

      if (transfer.business_id !== businessId) {
        throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant.");
      }

      if (transfer.status === "EXECUTED" || transfer.status === "ACCEPTED" || transfer.status === "REJECTED") {
        throw new FinopsException(
          "TRANSFER_ALREADY_FINALIZED",
          `Le transfert [${transferId}] est déjà finalisé (statut actuel : ${transfer.status}).`
        );
      }

      if (transfer.status === "PENDING_RECEIPT" || transfer.workflow_mode === "DESTINATION_ACCEPTANCE") {
        throw new FinopsException(
          "USE_DESTINATION_DECISION_ENDPOINT",
          `Le transfert [${transfer.reference || transferId}] doit être accepté ou rejeté par le responsable de la destination.`
        );
      }

      if (transfer.status !== "PENDING_APPROVAL") {
        throw new FinopsException(
          "INVALID_TRANSFER_STATUS",
          `Le transfert [${transferId}] ne peut pas être rejeté car son statut est '${transfer.status}'.`
        );
      }

      if (transfer.initiator_id === effectiveApproverId) {
        throw new FinopsException(
          "MAKER_CHECKER_VIOLATION",
          "Séparation des tâches (Maker-Checker) : L'initiateur du transfert ne peut pas rejeter sa propre transaction."
        );
      }

      if (normalizedRole === "MANAGER") {
        const approverBranch = effectiveApproverBranchId;
        const transferBranch = String(transfer.branch_id || (transfer as any).branchId || "").trim();
        if (!approverBranch || (transferBranch && approverBranch !== transferBranch)) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            `Un Manager ne peut rejeter que les transferts de sa succursale (${approverBranch || "NON_DEFINIE"} != ${transferBranch || "INCONNUE"}).`
          );
        }
      }

      const updatedTransfer: InternalTransfer = {
        ...transfer,
        status: "REJECTED",
        approver_id: effectiveApproverId,
        approver_name: effectiveApproverName,
        rejection_reason: rejectionReason.trim(),
        approved_at: now
      };

      // Forensic Audit Log
      const logId = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const logPayload = {
        id: logId,
        business_id: businessId,
        action: "INTERNAL_TRANSFER_REJECTED",
        actorId: effectiveApproverId,
        timestamp: now,
        details: `Rejet du transfert ${transfer.id}. Motif : ${rejectionReason.trim()}`,
        beforeState: { status: transfer.status },
        afterState: { status: "REJECTED", reason: rejectionReason.trim() },
        keyVersion: "v2_server"
      };
      const signature = computeServerHMACSignature(logPayload);

      const forensicLogRecord = {
        id: logId,
        business_id: businessId,
        actorId: effectiveApproverId,
        userName: effectiveApproverName,
        userRole: normalizedRole,
        action: "INTERNAL_TRANSFER_REJECTED",
        details: logPayload.details,
        beforeState: logPayload.beforeState,
        afterState: logPayload.afterState,
        keyVersion: "v2_server",
        timestamp: now,
        signature
      };

      transaction.set(transferRef, updatedTransfer, { merge: true });
      transaction.set(firestore.collection("forensic_logs").doc(logId), forensicLogRecord);

      if (idempRef) {
        transaction.set(idempRef, {
          id: `ik_${businessId}_reject_${idempotencyKey?.trim()}`,
          business_id: businessId,
          status: "COMPLETED",
          result: updatedTransfer,
          created_at: now
        });
      }

      return updatedTransfer;
    });
  }

  /**
   * Helper for Safe Funding from Bank / Capital Injection by Manager or Owner.
   */
  public static async fundSafe(
    params: FundSafeServerParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    this.validateActorContext(actor, params.businessId);

    const normalizedRole = (actor.role || "").trim().toUpperCase();
    if (!["MANAGER", "OWNER", "ADMIN", "SUPER_ADMIN"].includes(normalizedRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${actor.role}] n'est pas habilité à exécuter une alimentation directe de coffre.`
      );
    }

    let sourceType: TransferSourceType = "BANK";
    if (params.sourceType === "EQUITY_INJECTION") sourceType = "EQUITY_INJECTION";
    else if (params.sourceType === "SAFE") sourceType = "SAFE";
    else if (params.sourceType === "TILL") sourceType = "TILL";

    const requestParams: RequestInternalTransferParams = {
      businessId: params.businessId,
      sourceType,
      sourceId: params.sourceIdentifier,
      destinationType: "SAFE",
      destinationId: params.safeId,
      amountCents: params.amountCents,
      currency: params.currency,
      reason: params.reason,
      debitAccountCode: params.debitAccountCode,
      creditAccountCode: params.creditAccountCode,
      bankReference: params.referenceNumber,
      fundingCategory: sourceType === "BANK" ? "BANK_WITHDRAWAL" : sourceType === "EQUITY_INJECTION" ? "OWNER_INJECTION" : "INTER_SAFE",
      idempotencyKey: params.idempotencyKey
    };

    const transfer = await this.requestTransfer(requestParams, actor);

    // P2 Maker-Checker Enforcement:
    // fundSafe ALWAYS creates a PENDING_APPROVAL transfer; autoExecute self-approval is strictly eliminated.
    // Execution requires a distinct authorized checker (approver_id !== initiator_id).
    return transfer;
  }

  /**
   * Confirms physical cash receipt of an executed SAFE -> TILL transfer.
   * Strictly reserved to the real teller assigned to the destination till.
   * Never modifies balances, GL entries, amount, source, destination, or accounting status
   * (prevents double credit and double confirmation).
   */
  public static async confirmReceipt(
    transferId: string,
    params: ConfirmInternalTransferReceiptParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    const firestore = getAdminFirestore();
    this.validateActorContext(actor, params.businessId);

    if (!transferId || typeof transferId !== "string" || !transferId.trim()) {
      throw new FinopsException("INVALID_TRANSFER_ID", "L'identifiant du transfert est obligatoire.");
    }

    const { businessId, notes, idempotencyKey } = params;
    const normalizedRole = normalizeRole(actor.role) || (actor.role || "").trim().toUpperCase();
    const effectiveReceiverId = actor.uid.trim();
    const effectiveReceiverName = (actor.name || actor.email || actor.uid).trim();

    return await firestore.runTransaction(async (transaction) => {
      const now = new Date().toISOString();
      const transferRef = firestore.collection("internal_transfers").doc(transferId.trim());

      let idempRef: FirebaseFirestore.DocumentReference | null = null;
      if (idempotencyKey && idempotencyKey.trim()) {
        idempRef = firestore
          .collection("idempotency_keys")
          .doc(`ik_${businessId}_confirm_receipt_${idempotencyKey.trim()}`);
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data() || {};
          if (idempData.business_id && idempData.business_id !== businessId) {
            throw new FinopsException(
              "TENANT_ISOLATION_VIOLATION",
              "Violation d'isolation multi-tenant sur le verrou d'idempotence."
            );
          }
          if (idempData.status === "COMPLETED" && idempData.result) {
            return idempData.result as InternalTransfer;
          }
          if (idempData.status === "IN_FLIGHT") {
            throw new FinopsException(
              "DUPLICATE_OPERATION_IN_PROGRESS",
              "La confirmation de réception est déjà en cours de traitement."
            );
          }
        }
      }

      const transferSnap = await transaction.get(transferRef);
      if (!transferSnap.exists) {
        throw new FinopsException("TRANSFER_NOT_FOUND", `Le transfert [${transferId}] est introuvable.`);
      }

      const transfer = { id: transferSnap.id || transferId.trim(), ...(transferSnap.data() as InternalTransfer) };
      if (transfer.business_id !== businessId) {
        throw new FinopsException(
          "TENANT_ISOLATION_VIOLATION",
          `Le transfert [${transferId}] n'appartient pas à l'entreprise [${businessId}].`
        );
      }

      if (transfer.source_type !== "SAFE" || transfer.destination_type !== "TILL") {
        throw new FinopsException(
          "RECEIPT_NOT_APPLICABLE",
          "La confirmation de réception physique s'applique uniquement aux transferts Coffre ➔ Caisse."
        );
      }

      if (transfer.status !== "EXECUTED") {
        throw new FinopsException(
          "INVALID_TRANSFER_STATUS",
          `Le transfert [${transferId}] doit être approuvé et exécuté comptablement avant confirmation de réception (statut actuel : ${transfer.status}).`
        );
      }

      if (transfer.receipt_status === "CONFIRMED") {
        throw new FinopsException(
          "RECEIPT_ALREADY_CONFIRMED",
          `La réception physique du transfert [${transferId}] a déjà été confirmée.`
        );
      }

      if (transfer.receipt_status === "REFUSED" || transfer.receipt_status === "RESOLVED") {
        throw new FinopsException(
          "RECEIPT_ALREADY_FINALIZED",
          `Le transfert [${transferId}] est déjà en statut de réception '${transfer.receipt_status}' et ne peut plus être confirmé.`
        );
      }

      if (transfer.receipt_status !== "PENDING_RECEIPT") {
        throw new FinopsException(
          "INVALID_RECEIPT_STATUS",
          `Le transfert [${transferId}] n'est pas en attente de confirmation de réception.`
        );
      }

      const destTillRef = firestore.collection("cash_tills").doc(transfer.destination_id);
      const destTillSnap = await transaction.get(destTillRef);
      if (!destTillSnap.exists) {
        throw new FinopsException(
          "ENTITY_NOT_FOUND",
          `La caisse destinataire [${transfer.destination_id}] est introuvable.`
        );
      }

      const destTill = { id: destTillSnap.id || transfer.destination_id, ...(destTillSnap.data() as CashTill) };
      if (destTill.business_id !== businessId) {
        throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Caisse destinataire appartenant à un autre tenant.");
      }

      // Enforce branch scope if actor is branch-scoped
      if (isBranchScopedTellerRole(normalizedRole)) {
        const actorBranch = String(actor.branch_id || "").trim();
        const tillBranch = String(destTill.branch_id || "").trim();
        if (!actorBranch || (tillBranch && actorBranch !== tillBranch)) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            "Accès inter-succursale refusé pour la confirmation de réception."
          );
        }
      }

      // Strictly verify the actor is the real assigned teller for the destination till
      const isDestinationTeller = await CashContainerAdminService.verifyActorAssignedToTill({
        adminDb: firestore,
        actor: {
          uid: effectiveReceiverId,
          email: actor.email,
          emailVerified: actor.emailVerified,
          business_id: businessId
        },
        till: destTill
      });
      if (!isDestinationTeller) {
        throw new FinopsException(
          "NOT_DESTINATION_TELLER",
          "Accès refusé : seul le caissier affecté à la caisse destinataire peut confirmer la réception physique des fonds."
        );
      }

      const cleanNotes = typeof notes === "string" && notes.trim() ? notes.trim().slice(0, 500) : undefined;
      const receiptHistory: InternalTransferReceiptEvent[] = [
        ...(Array.isArray(transfer.receipt_history) ? transfer.receipt_history : []),
        {
          event_type: "RECEIPT_CONFIRMED",
          actor_id: effectiveReceiverId,
          actor_name: effectiveReceiverName,
          actor_role: normalizedRole,
          timestamp: now,
          ...(cleanNotes ? { reason: cleanNotes } : {})
        }
      ];

      // Strictly preserve accounting fields (amount, source, destination, status, GL link) untouched
      const updatedTransfer: InternalTransfer = {
        ...transfer,
        receipt_status: "CONFIRMED",
        receipt_confirmed_by_id: effectiveReceiverId,
        receipt_confirmed_by_name: effectiveReceiverName,
        receipt_confirmed_at: now,
        ...(cleanNotes ? { receipt_notes: cleanNotes } : {}),
        receipt_history: receiptHistory
      };

      const logId = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const logPayload = {
        id: logId,
        business_id: businessId,
        action: "INTERNAL_TRANSFER_RECEIPT_CONFIRMED",
        actorId: effectiveReceiverId,
        timestamp: now,
        details: `Réception physique confirmée par ${effectiveReceiverName} pour le transfert ${transfer.id} (${(transfer.amount_cents / 100).toLocaleString()} ${transfer.currency}) vers ${transfer.destination_name}.`,
        beforeState: { status: transfer.status, receipt_status: transfer.receipt_status },
        afterState: {
          status: updatedTransfer.status,
          receipt_status: "CONFIRMED",
          approver_id: transfer.approver_id || null,
          executed_by_id: transfer.executed_by_id || transfer.approver_id || null,
          receipt_confirmed_by_id: effectiveReceiverId,
          receipt_confirmed_at: now
        },
        keyVersion: "v2_server"
      };
      const signature = computeServerHMACSignature(logPayload);

      transaction.set(transferRef, updatedTransfer, { merge: true });
      transaction.set(firestore.collection("forensic_logs").doc(logId), {
        ...logPayload,
        userName: effectiveReceiverName,
        userRole: normalizedRole,
        signature
      });
      transaction.set(firestore.collection("event_outbox").doc(`evt_xfer_rcpt_${transfer.id}`), {
        eventId: `evt_xfer_rcpt_${transfer.id}`,
        businessId,
        module: "TREASURY_CASH",
        aggregate: "InternalTransfer",
        type: "CASH_INTERNAL_TRANSFER_RECEIPT_CONFIRMED",
        eventType: "CASH_INTERNAL_TRANSFER_RECEIPT_CONFIRMED",
        source: "ServerInternalTransferEngine",
        payload: {
          transferId: transfer.id,
          destinationTillId: transfer.destination_id,
          receiverId: effectiveReceiverId,
          amountCents: transfer.amount_cents,
          currency: transfer.currency,
          businessId
        },
        version: "1.0.0",
        status: "PENDING",
        timestamp: now
      });

      if (idempRef) {
        transaction.set(idempRef, {
          id: `ik_${businessId}_confirm_receipt_${idempotencyKey?.trim()}`,
          business_id: businessId,
          status: "COMPLETED",
          result: updatedTransfer,
          created_at: now
        });
      }

      return updatedTransfer;
    });
  }

  /**
   * Signals physical cash receipt refusal on an executed SAFE -> TILL transfer with mandatory reason.
   * Strictly reserved to the assigned destination teller.
   * Does NOT delete the transfer, does NOT cancel or reverse the accounting GL entry silently,
   * and keeps till closure blocked until supervisor resolution.
   */
  public static async refuseReceipt(
    transferId: string,
    params: RefuseInternalTransferReceiptParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    const firestore = getAdminFirestore();
    this.validateActorContext(actor, params.businessId);

    if (!transferId || typeof transferId !== "string" || !transferId.trim()) {
      throw new FinopsException("INVALID_TRANSFER_ID", "L'identifiant du transfert est obligatoire.");
    }

    const cleanReason = typeof params.reason === "string" ? params.reason.trim() : "";
    if (cleanReason.length < 5) {
      throw new FinopsException(
        "RECEIPT_REFUSAL_REASON_REQUIRED",
        "Un motif d'au moins 5 caractères est obligatoire pour signaler un refus de réception physique."
      );
    }

    const { businessId, idempotencyKey } = params;
    const normalizedRole = normalizeRole(actor.role) || (actor.role || "").trim().toUpperCase();
    const effectiveReceiverId = actor.uid.trim();
    const effectiveReceiverName = (actor.name || actor.email || actor.uid).trim();

    return await firestore.runTransaction(async (transaction) => {
      const now = new Date().toISOString();
      const transferRef = firestore.collection("internal_transfers").doc(transferId.trim());

      let idempRef: FirebaseFirestore.DocumentReference | null = null;
      if (idempotencyKey && idempotencyKey.trim()) {
        idempRef = firestore
          .collection("idempotency_keys")
          .doc(`ik_${businessId}_refuse_receipt_${idempotencyKey.trim()}`);
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data() || {};
          if (idempData.business_id && idempData.business_id !== businessId) {
            throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant.");
          }
          if (idempData.status === "COMPLETED" && idempData.result) {
            return idempData.result as InternalTransfer;
          }
          if (idempData.status === "IN_FLIGHT") {
            throw new FinopsException(
              "DUPLICATE_OPERATION_IN_PROGRESS",
              "Le signalement de refus de réception est déjà en cours de traitement."
            );
          }
        }
      }

      const transferSnap = await transaction.get(transferRef);
      if (!transferSnap.exists) {
        throw new FinopsException("TRANSFER_NOT_FOUND", `Le transfert [${transferId}] est introuvable.`);
      }

      const transfer = { id: transferSnap.id || transferId.trim(), ...(transferSnap.data() as InternalTransfer) };
      if (transfer.business_id !== businessId) {
        throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant.");
      }

      if (transfer.source_type !== "SAFE" || transfer.destination_type !== "TILL") {
        throw new FinopsException(
          "RECEIPT_NOT_APPLICABLE",
          "Le refus de réception physique s'applique uniquement aux transferts Coffre ➔ Caisse."
        );
      }

      if (transfer.status !== "EXECUTED") {
        throw new FinopsException(
          "INVALID_TRANSFER_STATUS",
          `Le transfert [${transferId}] doit être exécuté comptablement avant signalement de refus physique.`
        );
      }

      if (transfer.receipt_status === "CONFIRMED") {
        throw new FinopsException(
          "RECEIPT_ALREADY_CONFIRMED",
          `La réception physique du transfert [${transferId}] a déjà été confirmée.`
        );
      }

      if (transfer.receipt_status === "REFUSED" || transfer.receipt_status === "RESOLVED") {
        throw new FinopsException(
          "RECEIPT_ALREADY_FINALIZED",
          `Le transfert [${transferId}] est déjà en statut de réception '${transfer.receipt_status}'.`
        );
      }

      if (transfer.receipt_status !== "PENDING_RECEIPT") {
        throw new FinopsException(
          "INVALID_RECEIPT_STATUS",
          `Le transfert [${transferId}] n'est pas en attente de réception physique.`
        );
      }

      const destTillRef = firestore.collection("cash_tills").doc(transfer.destination_id);
      const destTillSnap = await transaction.get(destTillRef);
      if (!destTillSnap.exists) {
        throw new FinopsException(
          "ENTITY_NOT_FOUND",
          `La caisse destinataire [${transfer.destination_id}] est introuvable.`
        );
      }

      const destTill = { id: destTillSnap.id || transfer.destination_id, ...(destTillSnap.data() as CashTill) };
      if (destTill.business_id !== businessId) {
        throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Caisse destinataire appartenant à un autre tenant.");
      }

      if (isBranchScopedTellerRole(normalizedRole)) {
        const actorBranch = String(actor.branch_id || "").trim();
        const tillBranch = String(destTill.branch_id || "").trim();
        if (!actorBranch || (tillBranch && actorBranch !== tillBranch)) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            "Accès inter-succursale refusé pour le refus de réception."
          );
        }
      }

      const isDestinationTeller = await CashContainerAdminService.verifyActorAssignedToTill({
        adminDb: firestore,
        actor: {
          uid: effectiveReceiverId,
          email: actor.email,
          emailVerified: actor.emailVerified,
          business_id: businessId
        },
        till: destTill
      });
      if (!isDestinationTeller) {
        throw new FinopsException(
          "NOT_DESTINATION_TELLER",
          "Accès refusé : seul le caissier affecté à la caisse destinataire peut signaler un refus de réception physique."
        );
      }

      const receiptHistory: InternalTransferReceiptEvent[] = [
        ...(Array.isArray(transfer.receipt_history) ? transfer.receipt_history : []),
        {
          event_type: "RECEIPT_REFUSED",
          actor_id: effectiveReceiverId,
          actor_name: effectiveReceiverName,
          actor_role: normalizedRole,
          timestamp: now,
          reason: cleanReason.slice(0, 500)
        }
      ];

      // Accounting status remains EXECUTED (immutable); only physical receipt_status transitions to REFUSED
      const updatedTransfer: InternalTransfer = {
        ...transfer,
        receipt_status: "REFUSED",
        receipt_refused_by_id: effectiveReceiverId,
        receipt_refused_by_name: effectiveReceiverName,
        receipt_refused_at: now,
        receipt_refusal_reason: cleanReason.slice(0, 500),
        receipt_history: receiptHistory
      };

      const logId = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const logPayload = {
        id: logId,
        business_id: businessId,
        action: "INTERNAL_TRANSFER_RECEIPT_REFUSED",
        actorId: effectiveReceiverId,
        timestamp: now,
        details: `Refus de réception physique signalé par ${effectiveReceiverName} sur le transfert ${transfer.id} (${(transfer.amount_cents / 100).toLocaleString()} ${transfer.currency}). Motif : ${cleanReason.slice(0, 500)}`,
        beforeState: { status: transfer.status, receipt_status: transfer.receipt_status },
        afterState: {
          status: updatedTransfer.status,
          receipt_status: "REFUSED",
          approver_id: transfer.approver_id || null,
          executed_by_id: transfer.executed_by_id || transfer.approver_id || null,
          receipt_refused_by_id: effectiveReceiverId,
          receipt_refused_at: now,
          receipt_refusal_reason: cleanReason.slice(0, 500)
        },
        keyVersion: "v2_server"
      };
      const signature = computeServerHMACSignature(logPayload);

      transaction.set(transferRef, updatedTransfer, { merge: true });
      transaction.set(firestore.collection("forensic_logs").doc(logId), {
        ...logPayload,
        userName: effectiveReceiverName,
        userRole: normalizedRole,
        signature
      });
      transaction.set(firestore.collection("event_outbox").doc(`evt_xfer_rcpt_ref_${transfer.id}`), {
        eventId: `evt_xfer_rcpt_ref_${transfer.id}`,
        businessId,
        module: "TREASURY_CASH",
        aggregate: "InternalTransfer",
        type: "CASH_INTERNAL_TRANSFER_RECEIPT_REFUSED",
        eventType: "CASH_INTERNAL_TRANSFER_RECEIPT_REFUSED",
        source: "ServerInternalTransferEngine",
        payload: {
          transferId: transfer.id,
          destinationTillId: transfer.destination_id,
          refusedById: effectiveReceiverId,
          reason: cleanReason.slice(0, 500),
          amountCents: transfer.amount_cents,
          currency: transfer.currency,
          businessId
        },
        version: "1.0.0",
        status: "PENDING",
        timestamp: now
      });

      if (idempRef) {
        transaction.set(idempRef, {
          id: `ik_${businessId}_refuse_receipt_${idempotencyKey?.trim()}`,
          business_id: businessId,
          status: "COMPLETED",
          result: updatedTransfer,
          created_at: now
        });
      }

      return updatedTransfer;
    });
  }

  /**
   * Supervisor resolution of a physically refused SAFE -> TILL transfer before till closure is allowed.
   * Strictly reserved to executive/manager roles (OWNER, MANAGER, ADMIN, SUPER_ADMIN);
   * preserves the full accounting record and documents the corrective action (reversal transfer or reconciliation).
   */
  public static async resolveRefusedReceipt(
    transferId: string,
    params: ResolveRefusedReceiptParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    const firestore = getAdminFirestore();
    this.validateActorContext(actor, params.businessId);

    if (!transferId || typeof transferId !== "string" || !transferId.trim()) {
      throw new FinopsException("INVALID_TRANSFER_ID", "L'identifiant du transfert est obligatoire.");
    }

    const rawRole = normalizeRole(actor.role) || (actor.role || "").trim().toUpperCase();
    const normalizedRole =
      rawRole === "OWNER_ADMIN" || rawRole === "BUSINESS_OWNER"
        ? "OWNER"
        : rawRole === "ADMINISTRATOR"
        ? "ADMIN"
        : rawRole;
    if (
      TELLER_ROLES.has(normalizedRole) ||
      !canApproveInternalTransferRole(normalizedRole) ||
      !SUPERVISOR_TRANSFER_ROLES.has(normalizedRole)
    ) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${actor.role}] n'est pas habilité à résoudre un incident de réception physique.`
      );
    }

    let verifiedResolverBranchId: string | undefined;
    try {
      const verifiedActor = await verifyServerEmployeeOperationalProfile({
        adminDb: firestore,
        uid: actor.uid,
        email: actor.email,
        businessId: params.businessId,
        actorBranchId: actor.branch_id,
        actorRole: normalizedRole,
        isSuperAdmin: normalizedRole === "SUPER_ADMIN",
        capability: "transfer_approve"
      });
      verifiedResolverBranchId = verifiedActor.branchId;
    } catch (err: any) {
      if (err instanceof ServerProfileVerificationError) {
        throw new FinopsException(err.code, err.message);
      }
      throw err;
    }
    const effectiveResolverBranchId = String(verifiedResolverBranchId || actor.branch_id || "").trim();

    const cleanNotes = typeof params.resolutionNotes === "string" ? params.resolutionNotes.trim() : "";
    if (cleanNotes.length < 5) {
      throw new FinopsException(
        "RESOLUTION_NOTES_REQUIRED",
        "Un motif de résolution d'au moins 5 caractères est obligatoire."
      );
    }

    if (
      params.resolutionAction !== "REVERSAL_TRANSFER_CREATED" &&
      params.resolutionAction !== "RECONCILED_WITH_SUPERVISOR"
    ) {
      throw new FinopsException(
        "INVALID_RESOLUTION_ACTION",
        "Action de résolution invalide (REVERSAL_TRANSFER_CREATED ou RECONCILED_WITH_SUPERVISOR requis)."
      );
    }

    const { businessId, resolutionAction, resolutionReference } = params;
    const effectiveResolverId = actor.uid.trim();
    const effectiveResolverName = (actor.name || actor.email || actor.uid).trim();

    return await firestore.runTransaction(async (transaction) => {
      const now = new Date().toISOString();
      const transferRef = firestore.collection("internal_transfers").doc(transferId.trim());
      const transferSnap = await transaction.get(transferRef);
      if (!transferSnap.exists) {
        throw new FinopsException("TRANSFER_NOT_FOUND", `Le transfert [${transferId}] est introuvable.`);
      }

      const transfer = { id: transferSnap.id || transferId.trim(), ...(transferSnap.data() as InternalTransfer) };
      if (transfer.business_id !== businessId) {
        throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant.");
      }

      if (normalizedRole === "MANAGER") {
        const resolverBranch = effectiveResolverBranchId;
        const transferBranch = String(transfer.branch_id || (transfer as any).branchId || "").trim();
        if (!resolverBranch || (transferBranch && resolverBranch !== transferBranch)) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            "Un Manager ne peut résoudre que les incidents de réception de sa succursale."
          );
        }
      }

      if (transfer.status !== "EXECUTED" || transfer.receipt_status !== "REFUSED") {
        throw new FinopsException(
          "INVALID_RECEIPT_STATUS",
          `Seul un transfert exécuté en statut de réception 'REFUSED' peut être résolu (statut actuel : ${transfer.receipt_status || "AUCUN"}).`
        );
      }

      const cleanRef =
        typeof resolutionReference === "string" && resolutionReference.trim()
          ? resolutionReference.trim().slice(0, 120)
          : undefined;

      const receiptHistory: InternalTransferReceiptEvent[] = [
        ...(Array.isArray(transfer.receipt_history) ? transfer.receipt_history : []),
        {
          event_type: "REFUSAL_RESOLVED",
          actor_id: effectiveResolverId,
          actor_name: effectiveResolverName,
          actor_role: normalizedRole,
          timestamp: now,
          reason: cleanNotes.slice(0, 500),
          resolution_action: resolutionAction,
          ...(cleanRef ? { resolution_reference: cleanRef } : {})
        }
      ];

      const updatedTransfer: InternalTransfer = {
        ...transfer,
        receipt_status: "RESOLVED",
        receipt_resolved_by_id: effectiveResolverId,
        receipt_resolved_by_name: effectiveResolverName,
        receipt_resolved_at: now,
        receipt_resolution_action: resolutionAction,
        receipt_resolution_notes: cleanNotes.slice(0, 500),
        ...(cleanRef ? { receipt_resolution_reference: cleanRef } : {}),
        receipt_history: receiptHistory
      };

      const logId = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const logPayload = {
        id: logId,
        business_id: businessId,
        action: "INTERNAL_TRANSFER_REFUSAL_RESOLVED",
        actorId: effectiveResolverId,
        timestamp: now,
        details: `Résolution superviseur (${resolutionAction}) du refus de réception sur le transfert ${transfer.id}. Notes : ${cleanNotes.slice(0, 500)}`,
        beforeState: { status: transfer.status, receipt_status: transfer.receipt_status },
        afterState: {
          status: updatedTransfer.status,
          receipt_status: "RESOLVED",
          resolution_action: resolutionAction,
          resolution_reference: cleanRef || null,
          resolved_by_id: effectiveResolverId,
          resolved_at: now
        },
        keyVersion: "v2_server"
      };
      const signature = computeServerHMACSignature(logPayload);

      transaction.set(transferRef, updatedTransfer, { merge: true });
      transaction.set(firestore.collection("forensic_logs").doc(logId), {
        ...logPayload,
        userName: effectiveResolverName,
        userRole: normalizedRole,
        signature
      });

      return updatedTransfer;
    });
  }

  /**
   * Resolves whether an authenticated actor is authorized to accept or reject a PENDING_RECEIPT transfer
   * for its destination container (TILL or SAFE).
   * - Never allows initiator self-acceptance/self-rejection (Maker-Checker strict).
   * - For TILL: assigned teller (or active session teller if unassigned). Unassigned tills fall back to branch-scoped supervisor.
   * - For SAFE: assigned manager_id (or branch-scoped MANAGER / OWNER / ADMIN / SUPER_ADMIN). Teller roles (including HEAD_TELLER / MASTER_HEAD_TELLER) are strictly denied.
   */
  private static async verifyDestinationReceiverAuthorization(params: {
    firestore: FirebaseFirestore.Firestore;
    actor: ServerActorContext;
    businessId: string;
    transfer: InternalTransfer;
    destTillData: CashTill | null;
    destSafeData: BranchSafe | null;
    normalizedRole: string;
  }): Promise<void> {
    const { firestore, actor, businessId, transfer, destTillData, destSafeData, normalizedRole } = params;
    const actorUid = actor.uid.trim();

    if (transfer.initiator_id === actorUid) {
      throw new FinopsException(
        "MAKER_CHECKER_VIOLATION",
        "Séparation des tâches (Maker-Checker) : l'expéditeur ne peut jamais accepter ni rejeter son propre transfert."
      );
    }

    if (transfer.destination_type === "TILL") {
      if (!destTillData) {
        throw new FinopsException("ENTITY_NOT_FOUND", `La caisse destination [${transfer.destination_id}] est introuvable.`);
      }
      // GATE TILL-04C: Strict destination assignment requirement (NO supervisor fallback on TILL).
      // HEAD_TELLER and MASTER_HEAD_TELLER may accept/reject ONLY when personally and actively assigned
      // to the destination TILL (and inside authorizedBranchIds for MASTER_HEAD_TELLER).
      if (normalizedRole === "MASTER_HEAD_TELLER") {
        const allowlist = await resolveVerifiedAuthorizedBranchIds({
          adminDb: firestore,
          uid: actorUid,
          businessId
        });
        const tillBranch = String(destTillData.branch_id || transfer.destination_branch_id || transfer.branch_id || "").trim();
        if (allowlist.length === 0 || (tillBranch && !allowlist.includes(tillBranch))) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            "Accès refusé : succursale hors du périmètre autorisé (authorizedBranchIds) de ce MASTER_HEAD_TELLER."
          );
        }
      } else if (normalizedRole === "HEAD_TELLER") {
        const actorBranch = String(actor.branch_id || "").trim();
        const tillBranch = String(destTillData.branch_id || transfer.destination_branch_id || transfer.branch_id || "").trim();
        if (!actorBranch || (tillBranch && actorBranch !== tillBranch)) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            "Accès refusé : un HEAD_TELLER ne peut décider que sur une caisse assignée de sa succursale."
          );
        }
      }

      const isAssignedTeller = await CashContainerAdminService.verifyActorAssignedToTill({
        adminDb: firestore,
        actor: {
          uid: actorUid,
          email: actor.email,
          emailVerified: actor.emailVerified,
          business_id: businessId
        },
        till: destTillData
      });
      if (!isAssignedTeller) {
        throw new FinopsException(
          "NOT_DESTINATION_TELLER",
          `Accès refusé : seul le caissier activement affecté à la caisse destinataire "${destTillData.name}" peut accepter ou rejeter ce transfert.`
        );
      }
      return;
    }

    if (transfer.destination_type === "SAFE") {
      if (!destSafeData) {
        throw new FinopsException("ENTITY_NOT_FOUND", `Le coffre destination [${transfer.destination_id}] est introuvable.`);
      }
      // Strictly forbid ALL teller roles (including HEAD_TELLER / MASTER_HEAD_TELLER) from approving/accepting SAFE transfers
      if (TELLER_ROLES.has(normalizedRole)) {
        throw new FinopsException(
          "FORBIDDEN_ROLE",
          `Le rôle [${normalizedRole}] ne dispose pas du privilège d'acceptation sur un coffre-fort.`
        );
      }
      const safeManagerId = String(destSafeData.manager_id || "").trim();
      if (safeManagerId) {
        let matchesManager = safeManagerId === actorUid;
        if (!matchesManager) {
          const empSnap = await firestore.collection("employees").doc(safeManagerId).get();
          const empData = empSnap.exists ? empSnap.data() : null;
          const linkedUid = String(empData?.firebase_uid || empData?.uid || empData?.userId || "").trim();
          if (linkedUid && linkedUid === actorUid) {
            matchesManager = true;
          }
        }
        if (matchesManager) return;
        // Executives (OWNER / ADMIN / SUPER_ADMIN) retain oversight on managed safes when distinct from initiator
        if (["OWNER", "ADMIN", "SUPER_ADMIN"].includes(normalizedRole)) {
          return;
        }
        throw new FinopsException(
          "NOT_DESTINATION_RECEIVER",
          `Accès refusé : seul le responsable affecté au coffre "${destSafeData.name}" (ou un Owner/Admin) peut accepter ou rejeter ce transfert.`
        );
      }

      if (!SUPERVISOR_TRANSFER_ROLES.has(normalizedRole)) {
        throw new FinopsException(
          "FORBIDDEN_ROLE",
          `Le rôle [${normalizedRole}] n'est pas habilité à accepter ou rejeter un transfert vers un coffre-fort.`
        );
      }
      if (normalizedRole === "MANAGER") {
        const actorBranch = String(actor.branch_id || "").trim();
        const safeBranch = String(destSafeData.branch_id || transfer.branch_id || "").trim();
        if (!actorBranch || (safeBranch && actorBranch !== safeBranch)) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            "Un Manager ne peut décider que sur les coffres de sa succursale."
          );
        }
      }
      return;
    }

    // BANK destination fallback: supervisor only
    if (!SUPERVISOR_TRANSFER_ROLES.has(normalizedRole) || TELLER_ROLES.has(normalizedRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${normalizedRole}] n'est pas habilité à valider un transfert vers une banque.`
      );
    }
  }

  /**
   * Gate 23: Atomic, idempotent destination acceptance for PENDING_RECEIPT transfers
   * covering ALL 4 directions (SAFE->TILL, TILL->SAFE, TILL->TILL, SAFE->SAFE).
   * Debits source once, credits destination once, posts 1 immutable balanced GL entry,
   * clears source reservation, and transitions status to ACCEPTED.
   */
  public static async acceptIncomingTransfer(
    transferId: string,
    params: AcceptIncomingTransferParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    const firestore = getAdminFirestore();
    this.validateActorContext(actor, params.businessId);

    if (!transferId || typeof transferId !== "string" || !transferId.trim()) {
      throw new FinopsException("INVALID_TRANSFER_ID", "L'identifiant du transfert est obligatoire.");
    }

    const { businessId, notes, idempotencyKey } = params;
    const rawRole = normalizeRole(actor.role) || (actor.role || "").trim().toUpperCase();
    const normalizedRole =
      rawRole === "OWNER_ADMIN" || rawRole === "BUSINESS_OWNER"
        ? "OWNER"
        : rawRole === "ADMINISTRATOR"
        ? "ADMIN"
        : rawRole;

    const effectiveReceiverId = actor.uid.trim();
    const effectiveReceiverName = (actor.name || actor.email || actor.uid).trim();

    return await firestore.runTransaction(async (transaction) => {
      const now = new Date().toISOString();
      const transferRef = firestore.collection("internal_transfers").doc(transferId.trim());

      // Idempotency lock (safe replay on HTTP retry / double-click)
      let idempRef: FirebaseFirestore.DocumentReference | null = null;
      if (idempotencyKey && idempotencyKey.trim()) {
        idempRef = firestore
          .collection("idempotency_keys")
          .doc(`ik_${businessId}_accept_${idempotencyKey.trim()}`);
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data() || {};
          if (idempData.business_id && idempData.business_id !== businessId) {
            throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant sur la clé d'idempotence.");
          }
          if (idempData.status === "COMPLETED" && idempData.result) {
            return idempData.result as InternalTransfer;
          }
          if (idempData.status === "IN_FLIGHT") {
            throw new FinopsException("DUPLICATE_OPERATION_IN_PROGRESS", "L'acceptation de ce transfert est déjà en cours.");
          }
        }
      }

      const transferSnap = await transaction.get(transferRef);
      if (!transferSnap.exists) {
        throw new FinopsException("TRANSFER_NOT_FOUND", `Le transfert [${transferId}] est introuvable.`);
      }

      const transfer = { id: transferSnap.id || transferId.trim(), ...(transferSnap.data() as InternalTransfer) };
      if (transfer.business_id !== businessId) {
        throw new FinopsException("TENANT_ISOLATION_VIOLATION", `Le transfert [${transferId}] n'appartient pas au tenant [${businessId}].`);
      }

      if (isTerminalTransferStatus(transfer.status)) {
        throw new FinopsException(
          "TRANSFER_ALREADY_FINALIZED",
          `Le transfert [${transfer.reference || transferId}] est déjà finalisé (statut : ${transfer.status}).`
        );
      }

      if (transfer.status !== "PENDING_RECEIPT") {
        throw new FinopsException(
          "INVALID_TRANSFER_STATUS",
          `Le transfert [${transfer.reference || transferId}] est en statut '${transfer.status}' et ne peut pas être accepté par la destination.`
        );
      }

      if (transfer.expires_at && Date.parse(transfer.expires_at) < Date.now()) {
        throw new FinopsException(
          "TRANSFER_EXPIRED",
          `Le transfert [${transfer.reference || transferId}] a expiré.`
        );
      }

      // Read source and destination containers
      let sourceRef: FirebaseFirestore.DocumentReference | null = null;
      let destRef: FirebaseFirestore.DocumentReference | null = null;
      let sourceTillData: CashTill | null = null;
      let sourceSafeData: BranchSafe | null = null;
      let destTillData: CashTill | null = null;
      let destSafeData: BranchSafe | null = null;

      if (transfer.source_type === "TILL") {
        sourceRef = firestore.collection("cash_tills").doc(transfer.source_id);
        const snap = await transaction.get(sourceRef);
        if (!snap.exists) throw new FinopsException("ENTITY_NOT_FOUND", `La caisse source [${transfer.source_id}] est introuvable.`);
        sourceTillData = { id: snap.id || transfer.source_id, ...(snap.data() as CashTill) };
        if (sourceTillData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Caisse source appartenant à un autre tenant.");
        }
      } else if (transfer.source_type === "SAFE") {
        sourceRef = firestore.collection("branch_safes").doc(transfer.source_id);
        const snap = await transaction.get(sourceRef);
        if (!snap.exists) throw new FinopsException("ENTITY_NOT_FOUND", `Le coffre source [${transfer.source_id}] est introuvable.`);
        sourceSafeData = { id: snap.id || transfer.source_id, ...(snap.data() as BranchSafe) };
        if (sourceSafeData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Coffre source appartenant à un autre tenant.");
        }
      }

      if (transfer.destination_type === "TILL") {
        destRef = firestore.collection("cash_tills").doc(transfer.destination_id);
        const snap = await transaction.get(destRef);
        if (!snap.exists) throw new FinopsException("ENTITY_NOT_FOUND", `La caisse destination [${transfer.destination_id}] est introuvable.`);
        destTillData = { id: snap.id || transfer.destination_id, ...(snap.data() as CashTill) };
        if (destTillData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Caisse destination appartenant à un autre tenant.");
        }
      } else if (transfer.destination_type === "SAFE") {
        destRef = firestore.collection("branch_safes").doc(transfer.destination_id);
        const snap = await transaction.get(destRef);
        if (!snap.exists) throw new FinopsException("ENTITY_NOT_FOUND", `Le coffre destination [${transfer.destination_id}] est introuvable.`);
        destSafeData = { id: snap.id || transfer.destination_id, ...(snap.data() as BranchSafe) };
        if (destSafeData.business_id !== businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Coffre destination appartenant à un autre tenant.");
        }
      }

      // Verify destination receiver authority + anti-self-acceptance
      await this.verifyDestinationReceiverAuthorization({
        firestore,
        actor,
        businessId,
        transfer,
        destTillData,
        destSafeData,
        normalizedRole
      });

      // Read active sessions for tills
      let sourceSessionRef: FirebaseFirestore.DocumentReference | null = null;
      let destSessionRef: FirebaseFirestore.DocumentReference | null = null;
      let sourceSessionData: TillSession | null = null;
      let destSessionData: TillSession | null = null;
      let closureSessionRef: FirebaseFirestore.DocumentReference | null = null;
      let closureSessionData: TillSession | null = null;

      if (sourceTillData?.active_session_id) {
        sourceSessionRef = firestore.collection("till_sessions").doc(sourceTillData.active_session_id);
        const sSnap = await transaction.get(sourceSessionRef);
        if (sSnap.exists) sourceSessionData = sSnap.data() as TillSession;
      }
      if (destTillData?.active_session_id) {
        destSessionRef = firestore.collection("till_sessions").doc(destTillData.active_session_id);
        const dSnap = await transaction.get(destSessionRef);
        if (dSnap.exists) destSessionData = dSnap.data() as TillSession;
      }

      const isClosureRemittance =
        transfer.source_type === "TILL" &&
        transfer.destination_type === "SAFE" &&
        Boolean(transfer.closure_session_id && String(transfer.closure_session_id).trim());
      if (isClosureRemittance && transfer.closure_session_id) {
        closureSessionRef = firestore.collection("till_sessions").doc(String(transfer.closure_session_id).trim());
        const cSnap = await transaction.get(closureSessionRef);
        if (cSnap.exists) {
          closureSessionData = cSnap.data() as TillSession;
        }
      }

      // Validate container states & currency integrity
      if (sourceTillData) {
        if (sourceTillData.currency !== transfer.currency) {
          throw new FinopsException("CURRENCY_MISMATCH", `Incohérence de devise sur la caisse source (${sourceTillData.currency} != ${transfer.currency}).`);
        }
        if (isClosureRemittance) {
          if (sourceTillData.status === "LOCKED") {
            throw new FinopsException("SESSION_NOT_ACTIVE", `La caisse source [${sourceTillData.name}] est verrouillée.`);
          }
        } else if (sourceTillData.status !== "OPEN" || (sourceTillData.active_session_id && sourceSessionData && sourceSessionData.status !== "ACTIVE")) {
          throw new FinopsException("SESSION_NOT_ACTIVE", `La caisse source [${sourceTillData.name}] doit être ouverte avec une session active.`);
        }
      }
      if (destTillData) {
        if (destTillData.currency !== transfer.currency) {
          throw new FinopsException("CURRENCY_MISMATCH", `Incohérence de devise sur la caisse destination (${destTillData.currency} != ${transfer.currency}).`);
        }
        if (destTillData.status !== "OPEN" || (destTillData.active_session_id && destSessionData && destSessionData.status !== "ACTIVE")) {
          throw new FinopsException("SESSION_NOT_ACTIVE", `La caisse destination [${destTillData.name}] doit être ouverte avec une session active.`);
        }
      }
      if (sourceSafeData) {
        if (sourceSafeData.currency !== transfer.currency) {
          throw new FinopsException("CURRENCY_MISMATCH", `Incohérence de devise sur le coffre source (${sourceSafeData.currency} != ${transfer.currency}).`);
        }
        if (sourceSafeData.status === "LOCKED" || sourceSafeData.status === "SUSPENDED") {
          throw new FinopsException("SAFE_NOT_ACTIVE", `Le coffre source [${sourceSafeData.name}] est indisponible (${sourceSafeData.status}).`);
        }
      }
      if (destSafeData) {
        if (destSafeData.currency !== transfer.currency) {
          throw new FinopsException("CURRENCY_MISMATCH", `Incohérence de devise sur le coffre destination (${destSafeData.currency} != ${transfer.currency}).`);
        }
        if (destSafeData.status === "LOCKED" || destSafeData.status === "SUSPENDED") {
          throw new FinopsException("SAFE_NOT_ACTIVE", `Le coffre destination [${destSafeData.name}] est indisponible (${destSafeData.status}).`);
        }
      }

      if (sourceTillData && destTillData && sourceTillData.branch_id !== destTillData.branch_id) {
        throw new FinopsException(
          "BRANCH_MISMATCH",
          `Les transferts directs caisse à caisse doivent rester dans la même succursale.`
        );
      }

      // Revalidate source balance taking OTHER pending reservations into account
      const sourceBalanceCents = sourceTillData
        ? Math.round(Number(sourceTillData.balance_cents || 0))
        : sourceSafeData
        ? Math.round(Number(sourceSafeData.balance_cents || 0))
        : null;

      if (sourceBalanceCents !== null) {
        let otherReservedCents = 0;
        const trfCol = firestore.collection("internal_transfers") as any;
        if (typeof trfCol?.where === "function") {
          const otherSnap = await transaction.get(
            trfCol.where("business_id", "==", businessId).where("source_id", "==", transfer.source_id)
          );
          for (const d of (otherSnap?.docs || []) as any[]) {
            const tr = (typeof d.data === "function" ? d.data() : d.data) as Record<string, any> | undefined;
            if (!tr || d.id === transfer.id || tr.id === transfer.id) continue;
            if (tr.source_type && String(tr.source_type).toUpperCase() !== transfer.source_type) continue;
            if (String(tr.currency || "").toUpperCase() !== transfer.currency) continue;
            if (isPendingTransferReservationStatus(tr.status)) {
              otherReservedCents += Math.round(Number(tr.amount_cents || 0));
            }
          }
        }
        const availableForThisTransfer = sourceBalanceCents - otherReservedCents;
        if (availableForThisTransfer < transfer.amount_cents) {
          throw new FinopsException(
            "INSUFFICIENT_FUNDS",
            `Solde disponible insuffisant sur la source (${(Math.max(0, availableForThisTransfer) / 100).toLocaleString()} ${transfer.currency} disponible, ${(transfer.amount_cents / 100).toLocaleString()} ${transfer.currency} requis).`
          );
        }
      }

      // Atomic settlement: 1 debit source + 1 credit destination + 1 immutable balanced GL entry
      const glTxId = `gl_xfer_${transfer.id}`;
      const correlationId = `corr_accept_${transfer.id}_${Date.now()}`;
      const debitAccount =
        transfer.debit_account_code ||
        (transfer.destination_type === "SAFE"
          ? transfer.currency === "HTG" ? "1015" : "1025"
          : transfer.currency === "HTG" ? "1010" : "1020");
      const creditAccount =
        transfer.credit_account_code ||
        (transfer.source_type === "SAFE"
          ? transfer.currency === "HTG" ? "1015" : "1025"
          : transfer.currency === "HTG" ? "1010" : "1020");

      if (sourceTillData && sourceRef) {
        transaction.set(
          sourceRef,
          { ...sourceTillData, balance_cents: sourceTillData.balance_cents - transfer.amount_cents, updated_at: now },
          { merge: true }
        );
        if (sourceSessionRef && sourceSessionData && sourceSessionData.status === "ACTIVE") {
          const prevIn = Math.round(Number(sourceSessionData.total_inflows_cents || 0));
          const prevOut = Math.round(Number(sourceSessionData.total_outflows_cents || 0));
          const nextOut = prevOut + transfer.amount_cents;
          const openingBal = Math.round(Number(sourceSessionData.opening_balance_cents || 0));
          transaction.set(
            sourceSessionRef,
            {
              total_inflows_cents: prevIn,
              total_outflows_cents: nextOut,
              expected_closing_cents: openingBal + prevIn - nextOut,
              updated_at: now
            },
            { merge: true }
          );
        }
      } else if (sourceSafeData && sourceRef) {
        transaction.set(
          sourceRef,
          { ...sourceSafeData, balance_cents: sourceSafeData.balance_cents - transfer.amount_cents, updated_at: now },
          { merge: true }
        );
      }

      if (destTillData && destRef) {
        transaction.set(
          destRef,
          { ...destTillData, balance_cents: destTillData.balance_cents + transfer.amount_cents, updated_at: now },
          { merge: true }
        );
        if (destSessionRef && destSessionData && destSessionData.status === "ACTIVE") {
          const prevIn = Math.round(Number(destSessionData.total_inflows_cents || 0));
          const prevOut = Math.round(Number(destSessionData.total_outflows_cents || 0));
          const nextIn = prevIn + transfer.amount_cents;
          const openingBal = Math.round(Number(destSessionData.opening_balance_cents || 0));
          transaction.set(
            destSessionRef,
            {
              total_inflows_cents: nextIn,
              total_outflows_cents: prevOut,
              expected_closing_cents: openingBal + nextIn - prevOut,
              updated_at: now
            },
            { merge: true }
          );
        }
      } else if (destSafeData && destRef) {
        transaction.set(
          destRef,
          { ...destSafeData, balance_cents: destSafeData.balance_cents + transfer.amount_cents, updated_at: now },
          { merge: true }
        );
      }

      const resolvedGlBranchId =
        transfer.branch_id ||
        sourceTillData?.branch_id ||
        sourceSafeData?.branch_id ||
        destTillData?.branch_id ||
        destSafeData?.branch_id ||
        actor.branch_id ||
        "";
      if (!resolvedGlBranchId) {
        throw new FinopsException("MISSING_BRANCH_SCOPE", "L'identifiant de succursale (branch_id) est obligatoire.");
      }

      const ledgerTx: LedgerTransaction = {
        id: glTxId,
        businessId,
        business_id: businessId,
        branchId: resolvedGlBranchId,
        branch_id: resolvedGlBranchId,
        departmentId: "treasury",
        department_id: "treasury",
        date: getHaitiDateString(new Date(now)),
        description: `[TRANSFERT ACCEPTÉ ${transfer.reference || transfer.id}] ${transfer.source_name} ➔ ${transfer.destination_name}`,
        amount: transfer.amount_cents / 100,
        amount_cents: transfer.amount_cents,
        currency: transfer.currency,
        type: "TRANSFER" as any,
        category: transfer.funding_category || "INTERNAL_TRANSFER",
        status: "POSTED",
        debit_account: debitAccount,
        credit_account: creditAccount,
        debit_account_code: debitAccount,
        credit_account_code: creditAccount,
        debit: transfer.amount_cents / 100,
        credit: transfer.amount_cents / 100,
        debit_cents: transfer.amount_cents,
        credit_cents: transfer.amount_cents,
        debit_amount_cents: transfer.amount_cents,
        credit_amount_cents: transfer.amount_cents,
        source: "SYSTEM",
        signerId: effectiveReceiverId,
        createdBy: effectiveReceiverName,
        referenceTransactionId: transfer.id,
        isImmutable: true,
        metadata: {
          transferId: transfer.id,
          reference: transfer.reference || transfer.id,
          correlationId,
          sourceType: transfer.source_type,
          sourceId: transfer.source_id,
          destinationType: transfer.destination_type,
          destinationId: transfer.destination_id,
          initiatorId: transfer.initiator_id,
          acceptedById: effectiveReceiverId,
          acceptedAt: now
        }
      };

      const cleanNotes = typeof notes === "string" && notes.trim() ? notes.trim().slice(0, 500) : undefined;
      const lifecycleHistory: InternalTransferLifecycleEvent[] = [
        ...(Array.isArray(transfer.lifecycle_history) ? transfer.lifecycle_history : []),
        {
          from_status: "PENDING_RECEIPT",
          to_status: "ACCEPTED",
          event_type: "TRANSFER_ACCEPTED",
          actor_id: effectiveReceiverId,
          actor_name: effectiveReceiverName,
          actor_role: normalizedRole,
          timestamp: now,
          ...(cleanNotes ? { reason: cleanNotes } : {}),
          reference: transfer.reference || transfer.id
        }
      ];

      // Preserve immutable source/destination/amount/currency fields strictly
      const updatedTransfer: InternalTransfer = {
        ...transfer,
        status: "ACCEPTED",
        reservation_status: "SETTLED",
        source_reserved_cents: 0,
        receipt_status: "CONFIRMED",
        accepted_by_id: effectiveReceiverId,
        accepted_by_name: effectiveReceiverName,
        accepted_by_role: normalizedRole,
        accepted_at: now,
        executed_by_id: effectiveReceiverId,
        executed_by_name: effectiveReceiverName,
        executed_at: now,
        receipt_confirmed_by_id: effectiveReceiverId,
        receipt_confirmed_by_name: effectiveReceiverName,
        receipt_confirmed_at: now,
        ...(cleanNotes ? { receipt_notes: cleanNotes } : {}),
        gl_transaction_id: glTxId,
        lifecycle_history: lifecycleHistory
      };

      const logId = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const logPayload = {
        id: logId,
        business_id: businessId,
        action: "INTERNAL_TRANSFER_ACCEPTED_BY_DESTINATION",
        actorId: effectiveReceiverId,
        timestamp: now,
        details: `Acceptation destination par ${effectiveReceiverName} du transfert [${transfer.reference || transfer.id}] (${(transfer.amount_cents / 100).toLocaleString()} ${transfer.currency}) : ${transfer.source_name} ➔ ${transfer.destination_name}.`,
        beforeState: { status: transfer.status, reservation_status: transfer.reservation_status || "RESERVED" },
        afterState: { status: "ACCEPTED", reservation_status: "SETTLED", glTxId, acceptedById: effectiveReceiverId },
        keyVersion: "v2_server"
      };
      const signature = computeServerHMACSignature(logPayload);

      transaction.set(transferRef, updatedTransfer, { merge: true });
      if (closureSessionRef && closureSessionData && closureSessionData.business_id === businessId) {
        transaction.set(
          closureSessionRef,
          { remittance_status: "ACCEPTED", updated_at: now },
          { merge: true }
        );
      }
      transaction.set(firestore.collection("ledger_transactions").doc(glTxId), ledgerTx);
      transaction.set(firestore.collection("forensic_logs").doc(logId), {
        ...logPayload,
        userName: effectiveReceiverName,
        userRole: normalizedRole,
        signature
      });
      transaction.set(firestore.collection("event_outbox").doc(`evt_xfer_acc_${transfer.id}`), {
        eventId: `evt_xfer_acc_${transfer.id}`,
        correlationId,
        businessId,
        module: "TREASURY_CASH",
        aggregate: "InternalTransfer",
        type: "CASH_INTERNAL_TRANSFER_ACCEPTED",
        eventType: "CASH_INTERNAL_TRANSFER_ACCEPTED",
        source: "ServerInternalTransferEngine",
        payload: {
          transferId: transfer.id,
          reference: transfer.reference || transfer.id,
          sourceId: transfer.source_id,
          destinationId: transfer.destination_id,
          amountCents: transfer.amount_cents,
          currency: transfer.currency,
          acceptedById: effectiveReceiverId,
          businessId
        },
        version: "1.0.0",
        status: "PENDING",
        timestamp: now
      });

      if (idempRef) {
        transaction.set(idempRef, {
          id: `ik_${businessId}_accept_${idempotencyKey?.trim()}`,
          business_id: businessId,
          status: "COMPLETED",
          result: updatedTransfer,
          created_at: now
        });
      }

      return updatedTransfer;
    });
  }

  /**
   * Gate 23: Atomic, idempotent destination rejection for PENDING_RECEIPT transfers.
   * Requires mandatory reason (>=5 chars). Never credits destination, never writes GL entries,
   * releases reserved funds back to source available balance, and preserves transfer history permanently.
   */
  public static async rejectIncomingTransfer(
    transferId: string,
    params: RejectIncomingTransferParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    const firestore = getAdminFirestore();
    this.validateActorContext(actor, params.businessId);

    if (!transferId || typeof transferId !== "string" || !transferId.trim()) {
      throw new FinopsException("INVALID_TRANSFER_ID", "L'identifiant du transfert est obligatoire.");
    }

    const cleanReason = typeof params.rejectionReason === "string" ? params.rejectionReason.trim() : "";
    if (cleanReason.length < 5) {
      throw new FinopsException(
        "REJECTION_REASON_REQUIRED",
        "Un motif de rejet d'au moins 5 caractères est obligatoire pour refuser un transfert."
      );
    }

    const { businessId, idempotencyKey } = params;
    const rawRole = normalizeRole(actor.role) || (actor.role || "").trim().toUpperCase();
    const normalizedRole =
      rawRole === "OWNER_ADMIN" || rawRole === "BUSINESS_OWNER"
        ? "OWNER"
        : rawRole === "ADMINISTRATOR"
        ? "ADMIN"
        : rawRole;

    const effectiveReceiverId = actor.uid.trim();
    const effectiveReceiverName = (actor.name || actor.email || actor.uid).trim();

    return await firestore.runTransaction(async (transaction) => {
      const now = new Date().toISOString();
      const transferRef = firestore.collection("internal_transfers").doc(transferId.trim());

      let idempRef: FirebaseFirestore.DocumentReference | null = null;
      if (idempotencyKey && idempotencyKey.trim()) {
        idempRef = firestore
          .collection("idempotency_keys")
          .doc(`ik_${businessId}_reject_incoming_${idempotencyKey.trim()}`);
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data() || {};
          if (idempData.business_id && idempData.business_id !== businessId) {
            throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant sur la clé d'idempotence.");
          }
          if (idempData.status === "COMPLETED" && idempData.result) {
            return idempData.result as InternalTransfer;
          }
          if (idempData.status === "IN_FLIGHT") {
            throw new FinopsException("DUPLICATE_OPERATION_IN_PROGRESS", "Le rejet de ce transfert est déjà en cours.");
          }
        }
      }

      const transferSnap = await transaction.get(transferRef);
      if (!transferSnap.exists) {
        throw new FinopsException("TRANSFER_NOT_FOUND", `Le transfert [${transferId}] est introuvable.`);
      }

      const transfer = { id: transferSnap.id || transferId.trim(), ...(transferSnap.data() as InternalTransfer) };
      if (transfer.business_id !== businessId) {
        throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant.");
      }

      if (isTerminalTransferStatus(transfer.status)) {
        throw new FinopsException(
          "TRANSFER_ALREADY_FINALIZED",
          `Le transfert [${transfer.reference || transferId}] est déjà finalisé (statut : ${transfer.status}).`
        );
      }

      if (transfer.status !== "PENDING_RECEIPT") {
        throw new FinopsException(
          "INVALID_TRANSFER_STATUS",
          `Le transfert [${transfer.reference || transferId}] ne peut pas être rejeté car son statut est '${transfer.status}'.`
        );
      }

      let destTillData: CashTill | null = null;
      let destSafeData: BranchSafe | null = null;
      if (transfer.destination_type === "TILL") {
        const snap = await transaction.get(firestore.collection("cash_tills").doc(transfer.destination_id));
        if (snap.exists) {
          destTillData = { id: snap.id || transfer.destination_id, ...(snap.data() as CashTill) };
        }
      } else if (transfer.destination_type === "SAFE") {
        const snap = await transaction.get(firestore.collection("branch_safes").doc(transfer.destination_id));
        if (snap.exists) {
          destSafeData = { id: snap.id || transfer.destination_id, ...(snap.data() as BranchSafe) };
        }
      }

      let closureSessionRef: FirebaseFirestore.DocumentReference | null = null;
      let closureSessionData: TillSession | null = null;
      if (transfer.closure_session_id && String(transfer.closure_session_id).trim()) {
        closureSessionRef = firestore.collection("till_sessions").doc(String(transfer.closure_session_id).trim());
        const cSnap = await transaction.get(closureSessionRef);
        if (cSnap.exists) {
          closureSessionData = cSnap.data() as TillSession;
        }
      }

      await this.verifyDestinationReceiverAuthorization({
        firestore,
        actor,
        businessId,
        transfer,
        destTillData,
        destSafeData,
        normalizedRole
      });

      const lifecycleHistory: InternalTransferLifecycleEvent[] = [
        ...(Array.isArray(transfer.lifecycle_history) ? transfer.lifecycle_history : []),
        {
          from_status: "PENDING_RECEIPT",
          to_status: "REJECTED",
          event_type: "TRANSFER_REJECTED",
          actor_id: effectiveReceiverId,
          actor_name: effectiveReceiverName,
          actor_role: normalizedRole,
          timestamp: now,
          reason: cleanReason.slice(0, 500),
          reference: transfer.reference || transfer.id
        }
      ];

      // Zero balance mutation, zero GL entry — reservation released cleanly!
      const updatedTransfer: InternalTransfer = {
        ...transfer,
        status: "REJECTED",
        reservation_status: "RELEASED",
        source_reserved_cents: 0,
        receipt_status: "REFUSED",
        rejected_by_id: effectiveReceiverId,
        rejected_by_name: effectiveReceiverName,
        rejected_by_role: normalizedRole,
        rejected_at: now,
        rejection_reason: cleanReason.slice(0, 500),
        lifecycle_history: lifecycleHistory
      };

      const logId = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const logPayload = {
        id: logId,
        business_id: businessId,
        action: "INTERNAL_TRANSFER_REJECTED_BY_DESTINATION",
        actorId: effectiveReceiverId,
        timestamp: now,
        details: `Rejet destination par ${effectiveReceiverName} du transfert [${transfer.reference || transfer.id}]. Motif : ${cleanReason.slice(0, 500)}`,
        beforeState: { status: transfer.status, reservation_status: transfer.reservation_status || "RESERVED" },
        afterState: {
          status: "REJECTED",
          reservation_status: "RELEASED",
          rejection_reason: cleanReason.slice(0, 500),
          rejected_by_id: effectiveReceiverId
        },
        keyVersion: "v2_server"
      };
      const signature = computeServerHMACSignature(logPayload);

      transaction.set(transferRef, updatedTransfer, { merge: true });
      if (closureSessionRef && closureSessionData && closureSessionData.business_id === businessId) {
        transaction.set(
          closureSessionRef,
          { remittance_status: "REJECTED", updated_at: now },
          { merge: true }
        );
      }
      transaction.set(firestore.collection("forensic_logs").doc(logId), {
        ...logPayload,
        userName: effectiveReceiverName,
        userRole: normalizedRole,
        signature
      });
      transaction.set(firestore.collection("event_outbox").doc(`evt_xfer_rej_${transfer.id}`), {
        eventId: `evt_xfer_rej_${transfer.id}`,
        businessId,
        module: "TREASURY_CASH",
        aggregate: "InternalTransfer",
        type: "CASH_INTERNAL_TRANSFER_REJECTED",
        eventType: "CASH_INTERNAL_TRANSFER_REJECTED",
        source: "ServerInternalTransferEngine",
        payload: {
          transferId: transfer.id,
          reference: transfer.reference || transfer.id,
          sourceId: transfer.source_id,
          destinationId: transfer.destination_id,
          amountCents: transfer.amount_cents,
          currency: transfer.currency,
          rejectedById: effectiveReceiverId,
          reason: cleanReason.slice(0, 500),
          businessId
        },
        version: "1.0.0",
        status: "PENDING",
        timestamp: now
      });

      if (idempRef) {
        transaction.set(idempRef, {
          id: `ik_${businessId}_reject_incoming_${idempotencyKey?.trim()}`,
          business_id: businessId,
          status: "COMPLETED",
          result: updatedTransfer,
          created_at: now
        });
      }

      return updatedTransfer;
    });
  }

  /**
   * GATE TILL-04C: Atomic, idempotent cancellation of pending internal transfers.
   * - Requires cancellationReason (>= 5 chars).
   * - Blocks TTS closure remittances (`closure_session_id` present) with CLOSURE_REMITTANCE_NON_CANCELLABLE.
   * - Releases source reservation atomically with ZERO balance or GL mutation.
   */
  public static async cancelTransfer(
    transferId: string,
    params: CancelInternalTransferParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer> {
    const firestore = getAdminFirestore();
    this.validateActorContext(actor, params.businessId);

    if (!transferId || typeof transferId !== "string" || !transferId.trim()) {
      throw new FinopsException("INVALID_TRANSFER_ID", "L'identifiant du transfert est obligatoire.");
    }

    const cleanReason =
      typeof params.cancellationReason === "string" ? params.cancellationReason.trim() : "";
    if (cleanReason.length < 5) {
      throw new FinopsException(
        "CANCELLATION_REASON_REQUIRED",
        "Un motif d'annulation d'au moins 5 caractères est obligatoire."
      );
    }

    const { businessId, idempotencyKey } = params;
    const normalizedRole = normalizeCanonicalActorRole(actor.role);
    const effectiveActorId = actor.uid.trim();
    const effectiveActorName = (actor.name || actor.email || actor.uid).trim();

    const masterAllowlist =
      normalizedRole === "MASTER_HEAD_TELLER"
        ? await resolveVerifiedAuthorizedBranchIds({
            adminDb: firestore,
            uid: effectiveActorId,
            businessId
          })
        : [];

    return await firestore.runTransaction(async (transaction) => {
      const now = new Date().toISOString();
      const transferRef = firestore.collection("internal_transfers").doc(transferId.trim());

      let idempRef: FirebaseFirestore.DocumentReference | null = null;
      if (idempotencyKey && idempotencyKey.trim()) {
        idempRef = firestore
          .collection("idempotency_keys")
          .doc(`ik_${businessId}_cancel_internal_${idempotencyKey.trim()}`);
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data() || {};
          if (idempData.business_id && idempData.business_id !== businessId) {
            throw new FinopsException(
              "TENANT_ISOLATION_VIOLATION",
              "Violation d'isolation multi-tenant sur la clé d'idempotence."
            );
          }
          if (idempData.status === "COMPLETED" && idempData.result) {
            return idempData.result as InternalTransfer;
          }
          if (idempData.status === "IN_FLIGHT") {
            throw new FinopsException(
              "DUPLICATE_OPERATION_IN_PROGRESS",
              "L'annulation de ce transfert est déjà en cours."
            );
          }
        }
      }

      const transferSnap = await transaction.get(transferRef);
      if (!transferSnap.exists) {
        throw new FinopsException("TRANSFER_NOT_FOUND", `Le transfert [${transferId}] est introuvable.`);
      }

      const transfer = {
        id: transferSnap.id || transferId.trim(),
        ...(transferSnap.data() as InternalTransfer)
      };
      if (transfer.business_id !== businessId) {
        throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Violation d'isolation multi-tenant.");
      }

      if (isTerminalTransferStatus(transfer.status)) {
        throw new FinopsException(
          "TRANSFER_ALREADY_FINALIZED",
          `Le transfert [${transfer.reference || transferId}] est déjà finalisé (statut : ${transfer.status}).`
        );
      }

      if (transfer.status !== "PENDING_RECEIPT" && transfer.status !== "PENDING_APPROVAL") {
        throw new FinopsException(
          "INVALID_TRANSFER_STATUS",
          `Le transfert [${transfer.reference || transferId}] ne peut pas être annulé car son statut est '${transfer.status}'.`
        );
      }

      if (transfer.closure_session_id && String(transfer.closure_session_id).trim()) {
        throw new FinopsException(
          "CLOSURE_REMITTANCE_NON_CANCELLABLE",
          "Un transfert de clôture de caisse (TTS) ne peut pas être annulé directement. Le responsable du coffre doit l'accepter ou le rejeter."
        );
      }

      const isInitiator = transfer.initiator_id === effectiveActorId;
      let authorized = false;

      if (isInitiator) {
        authorized = true;
      } else if (["OWNER", "ADMIN", "SUPER_ADMIN"].includes(normalizedRole)) {
        authorized = true;
      } else if (normalizedRole === "MANAGER" || normalizedRole === "HEAD_TELLER") {
        const actorBranch = String(actor.branch_id || "").trim();
        const transferBranches = getTransferBranchSet(transfer);
        if (!actorBranch || (transferBranches.size > 0 && !transferBranches.has(actorBranch))) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            `Un ${normalizedRole} ne peut annuler que les transferts de sa succursale autorisée.`
          );
        }
        authorized = Boolean(actorBranch && transferBranches.has(actorBranch));
      } else if (normalizedRole === "MASTER_HEAD_TELLER") {
        const transferBranches = getTransferBranchSet(transfer);
        const matchesAllowlist =
          masterAllowlist.length > 0 &&
          Array.from(transferBranches).some((br) => masterAllowlist.includes(br));
        if (!matchesAllowlist) {
          throw new FinopsException(
            "BRANCH_ISOLATION_VIOLATION",
            "Annulation refusée : succursale hors du périmètre autorisé (authorizedBranchIds) de ce MASTER_HEAD_TELLER."
          );
        }
        authorized = true;
      }

      if (!authorized) {
        throw new FinopsException(
          "NOT_AUTHORIZED_TO_CANCEL",
          `Le rôle [${normalizedRole || "UNKNOWN"}] n'est pas autorisé à annuler ce transfert.`
        );
      }

      const lifecycleHistory: InternalTransferLifecycleEvent[] = [
        ...(Array.isArray(transfer.lifecycle_history) ? transfer.lifecycle_history : []),
        {
          from_status: transfer.status,
          to_status: "CANCELLED",
          event_type: "TRANSFER_CANCELLED",
          actor_id: effectiveActorId,
          actor_name: effectiveActorName,
          actor_role: normalizedRole,
          timestamp: now,
          reason: cleanReason.slice(0, 500),
          reference: transfer.reference || transfer.id
        }
      ];

      const updatedTransfer: InternalTransfer = {
        ...transfer,
        status: "CANCELLED",
        reservation_status: "RELEASED",
        source_reserved_cents: 0,
        cancelled_by_id: effectiveActorId,
        cancelled_by_name: effectiveActorName,
        cancelled_by_role: normalizedRole,
        cancelled_at: now,
        cancellation_reason: cleanReason.slice(0, 500),
        lifecycle_history: lifecycleHistory
      };

      const logId = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const logPayload = {
        id: logId,
        business_id: businessId,
        action: "INTERNAL_TRANSFER_CANCELLED",
        actorId: effectiveActorId,
        timestamp: now,
        details: `Annulation par ${effectiveActorName} (${normalizedRole}) du transfert [${transfer.reference || transfer.id}]. Motif : ${cleanReason.slice(0, 500)}`,
        beforeState: {
          status: transfer.status,
          reservation_status: transfer.reservation_status || "RESERVED"
        },
        afterState: {
          status: "CANCELLED",
          reservation_status: "RELEASED",
          cancellation_reason: cleanReason.slice(0, 500),
          cancelled_by_id: effectiveActorId
        },
        keyVersion: "v2_server"
      };
      const signature = computeServerHMACSignature(logPayload);

      transaction.set(transferRef, updatedTransfer, { merge: true });
      transaction.set(firestore.collection("forensic_logs").doc(logId), {
        ...logPayload,
        userName: effectiveActorName,
        userRole: normalizedRole,
        signature
      });
      transaction.set(firestore.collection("event_outbox").doc(`evt_xfer_can_${transfer.id}`), {
        eventId: `evt_xfer_can_${transfer.id}`,
        businessId,
        module: "TREASURY_CASH",
        aggregate: "InternalTransfer",
        type: "CASH_INTERNAL_TRANSFER_CANCELLED",
        eventType: "CASH_INTERNAL_TRANSFER_CANCELLED",
        source: "ServerInternalTransferEngine",
        payload: {
          transferId: transfer.id,
          reference: transfer.reference || transfer.id,
          sourceId: transfer.source_id,
          destinationId: transfer.destination_id,
          amountCents: transfer.amount_cents,
          currency: transfer.currency,
          cancelledById: effectiveActorId,
          cancelledByRole: normalizedRole,
          reason: cleanReason.slice(0, 500),
          businessId
        },
        version: "1.0.0",
        status: "PENDING",
        timestamp: now
      });

      if (idempRef) {
        transaction.set(idempRef, {
          id: `ik_${businessId}_cancel_internal_${idempotencyKey?.trim()}`,
          business_id: businessId,
          status: "COMPLETED",
          result: updatedTransfer,
          created_at: now
        });
      }

      return updatedTransfer;
    });
  }

  /**
   * GATE TILL-04C: Server-authoritative visibility query for internal transfers.
   * Never leaks transfers between unrelated tellers in the same branch.
   * Checks `branch_id`, `source_branch_id`, and `destination_branch_id`.
   */
  public static async listVisibleTransfers(
    params: ListVisibleTransfersParams,
    actor: ServerActorContext
  ): Promise<InternalTransfer[]> {
    const firestore = getAdminFirestore();
    this.validateActorContext(actor, params.businessId);

    const { businessId } = params;
    const normalizedRole = normalizeCanonicalActorRole(actor.role);
    const actorUid = actor.uid.trim();
    const maxLimit = Math.min(300, Math.max(1, Math.floor(params.limit ?? 200)));
    const statusFilter =
      typeof params.status === "string" && params.status.trim()
        ? params.status.trim().toUpperCase()
        : "";

    let q: FirebaseFirestore.Query = firestore
      .collection("internal_transfers")
      .where("business_id", "==", businessId);
    if (statusFilter) {
      q = q.where("status", "==", statusFilter);
    }
    const snap = await q.limit(maxLimit).get();
    if (!snap || snap.empty) {
      return [];
    }

    const allTransfers: InternalTransfer[] = snap.docs
      .map((d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) } as InternalTransfer))
      .filter((tr) => tr.business_id === businessId);

    const sortNewest = (list: InternalTransfer[]) =>
      list.sort(
        (a, b) =>
          (Date.parse(b.created_at || "") || 0) - (Date.parse(a.created_at || "") || 0)
      );

    if (["OWNER", "ADMIN", "SUPER_ADMIN", "ACCOUNTANT", "AUDITOR"].includes(normalizedRole)) {
      return sortNewest(allTransfers);
    }

    if (normalizedRole === "MASTER_HEAD_TELLER") {
      const allowlist = await resolveVerifiedAuthorizedBranchIds({
        adminDb: firestore,
        uid: actorUid,
        businessId
      });
      if (allowlist.length === 0) {
        return sortNewest(allTransfers.filter((tr) => tr.initiator_id === actorUid));
      }
      const allowSet = new Set(allowlist);
      return sortNewest(
        allTransfers.filter((tr) => {
          if (tr.initiator_id === actorUid) return true;
          for (const br of getTransferBranchSet(tr)) {
            if (allowSet.has(br)) return true;
          }
          return false;
        })
      );
    }

    if (normalizedRole === "MANAGER" || normalizedRole === "HEAD_TELLER") {
      const actorBranch = String(actor.branch_id || "").trim();
      if (!actorBranch) {
        return sortNewest(allTransfers.filter((tr) => tr.initiator_id === actorUid));
      }
      return sortNewest(
        allTransfers.filter((tr) => {
          if (tr.initiator_id === actorUid) return true;
          return getTransferBranchSet(tr).has(actorBranch);
        })
      );
    }

    const tillAssignmentCache = new Map<string, boolean>();
    const isAssignedToTillId = async (tillId: string): Promise<boolean> => {
      const cleanId = String(tillId || "").trim();
      if (!cleanId) return false;
      if (tillAssignmentCache.has(cleanId)) {
        return tillAssignmentCache.get(cleanId)!;
      }
      const tillSnap = await firestore.collection("cash_tills").doc(cleanId).get();
      if (!tillSnap.exists) {
        tillAssignmentCache.set(cleanId, false);
        return false;
      }
      const tillData = { id: tillSnap.id || cleanId, ...(tillSnap.data() as CashTill) };
      if (tillData.business_id !== businessId) {
        tillAssignmentCache.set(cleanId, false);
        return false;
      }
      const assigned = await CashContainerAdminService.verifyActorAssignedToTill({
        adminDb: firestore,
        actor: {
          uid: actorUid,
          email: actor.email,
          emailVerified: actor.emailVerified,
          business_id: businessId
        },
        till: tillData
      });
      tillAssignmentCache.set(cleanId, assigned);
      return assigned;
    };

    const visible: InternalTransfer[] = [];
    for (const tr of allTransfers) {
      if (tr.initiator_id === actorUid) {
        visible.push(tr);
        continue;
      }
      const srcType = String(tr.source_type || "").trim().toUpperCase();
      const dstType = String(tr.destination_type || "").trim().toUpperCase();
      if (srcType === "TILL" && (await isAssignedToTillId(tr.source_id))) {
        visible.push(tr);
        continue;
      }
      if (dstType === "TILL" && (await isAssignedToTillId(tr.destination_id))) {
        visible.push(tr);
      }
    }
    return sortNewest(visible);
  }

  /**
   * Validates server actor context against requested business ID.
   */
  private static validateActorContext(actor: ServerActorContext, requestedBusinessId: string): void {
    if (!actor || typeof actor !== "object") {
      throw new FinopsException(
        "MISSING_TENANT_CONTEXT",
        "Le contexte d'authentification serveur (actor) est obligatoire."
      );
    }

    if (!actor.uid || typeof actor.uid !== "string" || !actor.uid.trim()) {
      throw new FinopsException(
        "MISSING_TENANT_CONTEXT",
        "L'identifiant de l'utilisateur authentifié (actor.uid) est manquant."
      );
    }

    const actorBizId = (actor.business_id || "").trim();
    const reqBizId = (requestedBusinessId || "").trim();

    if (!actorBizId) {
      throw new FinopsException(
        "MISSING_TENANT_CONTEXT",
        "L'identifiant d'entreprise (actor.business_id) est manquant dans le jeton d'authentification."
      );
    }

    if (!reqBizId) {
      throw new FinopsException(
        "MISSING_TENANT_CONTEXT",
        "L'identifiant d'entreprise (businessId) est obligatoire dans la requête."
      );
    }

    if (actorBizId !== reqBizId) {
      throw new FinopsException(
        "TENANT_ISOLATION_VIOLATION",
        `Accès inter-tenant refusé : l'utilisateur (${actor.uid}) du tenant [${actorBizId}] tente d'opérer sur le tenant [${reqBizId}].`
      );
    }
  }
}
