import { getAdminFirestore } from "../../../lib/firebaseAdmin";
import {
  InternalTransfer,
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
  idempotencyKey?: string;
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
export class ServerInternalTransferEngine {
  /**
   * Initiates a new internal transfer request (caisse ↔ coffre ↔ banque ↔ apport).
   * Status: PENDING_APPROVAL.
   * Under Policy B, no funds are deducted from source at this stage.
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
      let sourceBranchId = effectiveBranchId;
      let destBranchId = effectiveBranchId;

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
            if (st === "PENDING_APPROVAL" || st === "PENDING") {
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
      } else if (destinationType === "BANK") {
        destName = "Compte Bancaire Commercial";
      }

      const resolvedTransferBranchId = sourceBranchId || destBranchId || effectiveBranchId;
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

      const transferRecord: InternalTransfer = {
        id: transferId,
        business_id: businessId,
        branch_id: resolvedTransferBranchId,
        source_type: sourceType,
        source_id: sourceId,
        source_name: sourceName,
        destination_type: destinationType,
        destination_id: destinationId,
        destination_name: destName,
        amount_cents: amountCents,
        currency,
        status: "PENDING_APPROVAL",
        initiator_id: effectiveOperatorId,
        initiator_name: effectiveOperatorName,
        initiator_role: effectiveOperatorRole,
        description: reason.trim() + (notes ? ` (${notes.trim()})` : ""),
        created_at: now,
        debit_account_code: defaultDebit,
        debit_account_name: params.debitAccountName || (destinationType === "SAFE" ? `Coffre ${currency}` : `Caisse ${currency}`),
        credit_account_code: defaultCredit,
        credit_account_name: params.creditAccountName || sourceName,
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
        details: `Initiation de demande de transfert de ${sourceName} vers ${destName} pour ${(amountCents / 100).toLocaleString()} ${currency}.`,
        afterState: { transferId, status: "PENDING_APPROVAL", amountCents, currency },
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

      if (transfer.status === "EXECUTED" || transfer.status === "REJECTED") {
        throw new FinopsException(
          "TRANSFER_ALREADY_FINALIZED",
          `Le transfert [${transferId}] est déjà finalisé (statut actuel : ${transfer.status}).`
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

      if (transfer.status === "EXECUTED" || transfer.status === "REJECTED") {
        throw new FinopsException(
          "TRANSFER_ALREADY_FINALIZED",
          `Le transfert [${transferId}] est déjà finalisé (statut actuel : ${transfer.status}).`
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
