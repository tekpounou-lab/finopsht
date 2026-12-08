import crypto from "crypto";
import { FinopsException } from "../../../modules/runtime/FinopsException";

export type IdempotencyStatus = "IN_PROGRESS" | "COMPLETED" | "FAILED_RETRYABLE";

export interface IdempotencyRecord {
  id: string;
  business_id: string;
  operation: string;
  actor_uid: string;
  fingerprint: string;
  status: IdempotencyStatus;
  result_summary?: Record<string, any> | null;
  error_code?: string;
  created_at_ms: number;
  updated_at_ms: number;
  locked_until_ms: number;
  expires_at_ms: number;
}

export interface IdempotencyBeginOutcome {
  action: "PROCEED" | "REPLAY_COMPLETED";
  docId: string;
  fingerprint: string;
  cachedResult?: Record<string, any> | null;
}

const DEFAULT_LOCK_LEASE_MS = 60_000;
const DEFAULT_EXPIRY_MS = 24 * 60 * 60 * 1000;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] !== undefined) {
        sorted[key] = canonicalize(obj[key]);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * FINOPS ERP — P0-1 Module C: Persistent Firestore Idempotency Service.
 * Compatible with serverless multi-instance execution (no in-memory Set/Map locks).
 */
export class PersistentIdempotencyService {
  public static computeFingerprint(payload: unknown): string {
    const normalized = JSON.stringify(canonicalize(payload ?? {}));
    return crypto.createHash("sha256").update(normalized).digest("hex");
  }

  public static buildDocId(businessId: string, operation: string, key: string): string {
    const safeBiz = businessId.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
    const safeOp = operation.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "_");
    const keyHash = crypto.createHash("sha256").update(key.trim()).digest("hex").slice(0, 24);
    return `idem_${safeBiz}_${safeOp}_${keyHash}`;
  }

  /**
   * Evaluates and acquires/replays an idempotency lock inside an active Firestore transaction.
   * Must be called during the READ phase before any writes, and commits the IN_PROGRESS marker
   * during the WRITE phase of the same transaction (or COMPLETED directly via markCompleted).
   */
  public static async evaluateInTransaction(params: {
    adminDb: any;
    transaction: any;
    businessId: string;
    operation: string;
    actorUid: string;
    idempotencyKey: string;
    payload: unknown;
    nowMs?: number;
    leaseMs?: number;
    expiryMs?: number;
  }): Promise<{
    outcome: IdempotencyBeginOutcome;
    docRef: any;
    nextRecord: IdempotencyRecord;
  }> {
    if (!params.idempotencyKey || !params.idempotencyKey.trim()) {
      throw new FinopsException(
        "MISSING_IDEMPOTENCY_KEY",
        "Une clé d'idempotence explicite est requise pour cette opération financière."
      );
    }

    if (!params.actorUid || !params.actorUid.trim()) {
      throw new FinopsException(
        "UNAUTHENTICATED",
        "Identifiant d'acteur requis pour l'idempotence."
      );
    }

    const nowMs = params.nowMs ?? Date.now();
    const leaseMs = params.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
    const expiryMs = params.expiryMs ?? DEFAULT_EXPIRY_MS;
    const fingerprint = this.computeFingerprint(params.payload);
    const docId = this.buildDocId(params.businessId, params.operation, params.idempotencyKey);
    const docRef = params.adminDb.collection("idempotency_keys").doc(docId);

    const snap = await params.transaction.get(docRef);
    if (snap && snap.exists) {
      const existing = (snap.data() || {}) as Partial<IdempotencyRecord>;
      const isExpired =
        typeof existing.expires_at_ms === "number" && nowMs >= existing.expires_at_ms;

      if (!isExpired) {
        if (existing.actor_uid && existing.actor_uid !== params.actorUid.trim()) {
          throw new FinopsException(
            "IDEMPOTENCY_ACTOR_MISMATCH",
            "Cette clé d'idempotence est liée à un autre utilisateur."
          );
        }
        if (existing.operation && existing.operation !== params.operation) {
          throw new FinopsException(
            "IDEMPOTENCY_OPERATION_MISMATCH",
            "Cette clé d'idempotence est déjà associée à une autre opération métier."
          );
        }
        if (existing.fingerprint && existing.fingerprint !== fingerprint) {
          throw new FinopsException(
            "IDEMPOTENCY_PAYLOAD_MISMATCH",
            "Réutilisation d'une clé d'idempotence avec un contenu de requête différent."
          );
        }
        if (existing.status === "COMPLETED") {
          return {
            outcome: {
              action: "REPLAY_COMPLETED",
              docId,
              fingerprint,
              cachedResult: existing.result_summary || null
            },
            docRef,
            nextRecord: existing as IdempotencyRecord
          };
        }
        if (
          existing.status === "IN_PROGRESS" &&
          typeof existing.locked_until_ms === "number" &&
          nowMs < existing.locked_until_ms
        ) {
          throw new FinopsException(
            "IDEMPOTENCY_CONCURRENT_IN_PROGRESS",
            "Une opération identique est déjà en cours d'exécution."
          );
        }
      }
    }

    const nextRecord: IdempotencyRecord = {
      id: docId,
      business_id: params.businessId.trim(),
      operation: params.operation,
      actor_uid: params.actorUid,
      fingerprint,
      status: "IN_PROGRESS",
      result_summary: null,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
      locked_until_ms: nowMs + leaseMs,
      expires_at_ms: nowMs + expiryMs
    };

    return {
      outcome: {
        action: "PROCEED",
        docId,
        fingerprint
      },
      docRef,
      nextRecord
    };
  }

  public static markCompletedInTransaction(
    transaction: any,
    docRef: any,
    record: IdempotencyRecord,
    resultSummary: Record<string, any>,
    nowMs = Date.now()
  ): void {
    transaction.set(
      docRef,
      {
        ...record,
        status: "COMPLETED" as IdempotencyStatus,
        result_summary: resultSummary,
        updated_at_ms: nowMs,
        locked_until_ms: nowMs
      },
      { merge: true }
    );
  }
}
