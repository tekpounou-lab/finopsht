import * as firestoreSdk from "firebase/firestore";
import { db } from "../../lib/firebase";
import { EventBus } from "../../modules/runtime/EventBus";
import { isQuotaExceededError, markFirestoreQuotaExceeded } from "../../utils/resilientFirestore";
import { toDateOnly } from "../../utils/dateNormalization";
import { FirestoreReadTelemetry } from "../observability/FirestoreReadTelemetry";

/**
 * Canonical payroll cycle statuses that freeze operational modifications
 * (attendance, shifts, leaves, adjustments) for their covered period.
 */
export const LOCKED_PAYROLL_STATUSES = [
  "LOCKED",
  "PESSIMISTIC_LOCKED",
  "SEALED",
  "PAID",
] as const;

export const LOCKED_PAYROLL_STATUS_SET = new Set<string>(LOCKED_PAYROLL_STATUSES);

/**
 * Cache Policy Contract (explicitly bounded & tenant-isolated):
 * - Scope: Strictly keyed by normalized `businessId` (no cross-tenant sharing).
 * - TTL: 30,000 ms (30 seconds) for client-side UX pre-checks and rapid kiosk/bulk operations.
 * - Security boundary: Client cache NEVER authorizes a financial mutation alone; every sensitive
 *   mutation is verified authoritatively on the backend inside Firestore transactions.
 * - Invalidation: Immediately invalidated on any payroll lifecycle mutation event
 *   (create, update, lock, unlock, seal, reverse, rollback, delete) for the affected business.
 * - Fail-closed guarantee: On ANY Firestore error (quota, network, permission) or missing date bounds
 *   on a locked cycle, verification MUST throw and NEVER assume the period is open.
 */
export const PAYROLL_LOCK_CACHE_TTL_MS = 30_000;
export const PAYROLL_LOCK_MAX_COMPLETE = 100;
export const PAYROLL_LOCK_SENTINEL_LIMIT = PAYROLL_LOCK_MAX_COMPLETE + 1;
const PAYROLL_LOCK_BROADCAST_CHANNEL = "finops_payroll_lock_invalidation_v1";

export interface LockedCycleDescriptor {
  id: string;
  businessId: string;
  status: string;
  startDate: string;
  endDate: string;
  label: string;
}

export interface LockedCyclesResult {
  cycles: LockedCycleDescriptor[];
  truncated: boolean;
}

interface LockedCycleCacheEntry {
  fetchedAt: number;
  expiresAt: number;
  cycles: LockedCycleDescriptor[];
}

export interface VerifyPayrollLockOptions {
  bypassCache?: boolean;
  ttlMs?: number;
  operation?: string;
  endpoint?: string;
  errorPrefix?: string;
}

const PAYROLL_LOCK_INVALIDATION_EVENTS = new Set<string>([
  "PAYROLL_CYCLE_CREATED",
  "PAYROLL_CYCLE_UPDATED",
  "PAYROLL_CYCLE_DELETED",
  "PAYROLL_CYCLE_LOCKED",
  "PAYROLL_CYCLE_UNLOCKED",
  "PAYROLL_CYCLE_SEALED",
  "PAYROLL_CYCLE_REVERSED",
  "PAYROLL_CYCLE_ROLLED_BACK",
  "PAYROLL_RUN_COMMITTED",
  "PAYROLL_PERIOD_LOCK_CHANGED",
]);

function nowMs(): number {
  return Date.now();
}

function perfNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function normalizeBusinessId(businessId: string): string {
  return typeof businessId === "string" ? businessId.trim() : "";
}

function extractDescriptor(docId: string, data: Record<string, any>, expectedBusinessId: string): LockedCycleDescriptor | null {
  if (!data || data.deleted === true || data.deleted === "true") {
    return null;
  }
  const status = String(data.status || "").trim().toUpperCase();
  if (!LOCKED_PAYROLL_STATUS_SET.has(status)) {
    return null;
  }
  const docBiz = String(data.business_id || data.businessId || "").trim();
  // Strict tenant isolation defense-in-depth: ignore documents from any other tenant
  if (docBiz && docBiz !== expectedBusinessId) {
    return null;
  }
  const rawStart = data.startDate || data.periodStart || data.period_start || data.start_date || "";
  const rawEnd = data.endDate || data.periodEnd || data.period_end || data.end_date || "";
  const startDate = toDateOnly(rawStart) || "";
  const endDate = toDateOnly(rawEnd) || "";

  return {
    id: docId || String(data.id || "unknown"),
    businessId: expectedBusinessId,
    status,
    startDate,
    endDate,
    label: String(data.cycleName || data.label || docId || "unknown"),
  };
}

function isMissingIndexError(err: any): boolean {
  const code = String(err?.code || "").toLowerCase();
  const msg = String(err?.message || "").toLowerCase();
  return (
    code === "failed-precondition" ||
    msg.includes("requires an index") ||
    msg.includes("failed_precondition")
  );
}

function createTruncationError(): Error {
  return new Error(
    `Vérification du verrouillage de paie impossible (fail-closed): résultat tronqué (> ${PAYROLL_LOCK_MAX_COMPLETE} cycles), complétude non démontrable.`
  );
}

class PayrollLockServiceClass {
  private cacheByBusiness = new Map<string, LockedCycleCacheEntry>();
  private inFlightByBusiness = new Map<string, Promise<LockedCyclesResult>>();
  private eventBusSubscribed = false;
  private broadcastChannel: BroadcastChannel | null = null;

  constructor() {
    this.ensureEventBusInvalidation();
    this.ensureCrossTabInvalidation();
  }

  private ensureEventBusInvalidation(): void {
    if (this.eventBusSubscribed) return;
    try {
      if (EventBus && typeof EventBus.subscribe === "function") {
        EventBus.subscribe("*", (event: any) => {
          const eventType = String(event?.type || event?.eventType || "").trim();
          if (!PAYROLL_LOCK_INVALIDATION_EVENTS.has(eventType)) return;
          const bizId = normalizeBusinessId(
            event?.businessId || event?.payload?.business_id || event?.payload?.businessId || ""
          );
          if (bizId) {
            this.invalidateBusiness(bizId);
          } else {
            this.invalidateAll();
          }
        });
        this.eventBusSubscribed = true;
      }
    } catch {
      // Safe fallback in minimal test environments where EventBus is partially mocked
    }
  }

  private ensureCrossTabInvalidation(): void {
    if (this.broadcastChannel) return;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        const ch = new BroadcastChannel(PAYROLL_LOCK_BROADCAST_CHANNEL);
        ch.onmessage = (ev: MessageEvent) => {
          const data = ev?.data;
          if (!data || typeof data !== "object") return;
          if (data.type === "INVALIDATE_BUSINESS" && typeof data.businessId === "string") {
            this.invalidateBusinessLocal(data.businessId);
          } else if (data.type === "INVALIDATE_ALL") {
            this.invalidateAllLocal();
          }
        };
        this.broadcastChannel = ch;
      }
    } catch {
      // BroadcastChannel unavailable in Node/restricted contexts
    }
  }

  private invalidateBusinessLocal(businessId: string): void {
    const biz = normalizeBusinessId(businessId);
    if (!biz) return;
    this.cacheByBusiness.delete(biz);
    this.inFlightByBusiness.delete(biz);
    FirestoreReadTelemetry.recordPayrollLockInvalidation(1);
  }

  private invalidateAllLocal(): void {
    const count = Math.max(1, this.cacheByBusiness.size);
    this.cacheByBusiness.clear();
    this.inFlightByBusiness.clear();
    FirestoreReadTelemetry.recordPayrollLockInvalidation(count);
  }

  /**
   * Immediately invalidates cached lock descriptors for a specific tenant (local + same-origin tabs).
   * Must be called whenever a payroll cycle is created, updated, locked, unlocked, sealed, reversed, or deleted.
   */
  public invalidateBusiness(businessId: string): void {
    const biz = normalizeBusinessId(businessId);
    if (!biz) return;
    this.invalidateBusinessLocal(biz);
    try {
      this.broadcastChannel?.postMessage({ type: "INVALIDATE_BUSINESS", businessId: biz });
    } catch {}
  }

  /**
   * Invalidates all cached payroll lock entries across tenants (e.g., on logout or global reset).
   */
  public invalidateAll(): void {
    this.invalidateAllLocal();
    try {
      this.broadcastChannel?.postMessage({ type: "INVALIDATE_ALL" });
    } catch {}
  }

  /**
   * Returns current cache entry metadata for diagnostics/tests (zero PII).
   */
  public getCacheMetadata(businessId: string): { cached: boolean; expiresAt?: number; lockedCount?: number } {
    const biz = normalizeBusinessId(businessId);
    const entry = this.cacheByBusiness.get(biz);
    if (!entry) return { cached: false };
    return {
      cached: nowMs() < entry.expiresAt,
      expiresAt: entry.expiresAt,
      lockedCount: entry.cycles.length,
    };
  }

  /**
   * Internal completeness-aware fetcher:
   * - Queries BOTH canonical `business_id` and legacy `businessId` in parallel so mixed-schema tenants
   *   can NEVER miss a legacy locked cycle.
   * - Uses sentinel `limit(PAYROLL_LOCK_MAX_COMPLETE + 1)` (`limit(101)`):
   *   - `<= 100` raw docs returned -> completeness mathematically proven (`truncated: false`).
   *   - `> 100` raw docs returned -> truncation explicitly detected (`truncated: true`), NEVER cached.
   * - Falls back to bounded single-field query ONLY on `failed-precondition` (missing composite index);
   *   quota, permission, and network errors ALWAYS fail closed immediately.
   */
  public async getLockedCyclesWithCompleteness(
    businessId: string,
    options: VerifyPayrollLockOptions = {}
  ): Promise<LockedCyclesResult> {
    const biz = normalizeBusinessId(businessId);
    if (!biz) {
      throw new Error(
        "Vérification du verrouillage de paie impossible (fail-closed): identifiant entreprise manquant."
      );
    }

    const startPerf = perfNow();
    const ttlMs = typeof options.ttlMs === "number" && options.ttlMs >= 0 ? options.ttlMs : PAYROLL_LOCK_CACHE_TTL_MS;
    const operation = options.operation || "payroll_lock.verify";

    // 1. Fresh cache lookup (only complete, non-truncated results are ever cached)
    if (!options.bypassCache && ttlMs > 0) {
      const cached = this.cacheByBusiness.get(biz);
      if (cached && nowMs() < cached.expiresAt) {
        FirestoreReadTelemetry.record({
          operation,
          endpoint: options.endpoint,
          collection: "payroll_cycles",
          outcome: "FRESH_CACHE_HIT",
          firestoreQueries: 0,
          docsRead: 0,
          durationMs: perfNow() - startPerf,
          isPayrollLock: true,
        });
        return { cycles: cached.cycles, truncated: false };
      }
    }

    // 2. Coalesce concurrent identical in-flight requests for the same tenant
    if (!options.bypassCache) {
      const existingInFlight = this.inFlightByBusiness.get(biz);
      if (existingInFlight) {
        try {
          const result = await existingInFlight;
          FirestoreReadTelemetry.record({
            operation,
            endpoint: options.endpoint,
            collection: "payroll_cycles",
            outcome: "IN_FLIGHT_COALESCED",
            firestoreQueries: 0,
            docsRead: 0,
            durationMs: perfNow() - startPerf,
            isPayrollLock: true,
          });
          return result;
        } catch (err) {
          FirestoreReadTelemetry.record({
            operation,
            endpoint: options.endpoint,
            collection: "payroll_cycles",
            outcome: isQuotaExceededError(err) ? "QUOTA_ERROR" : "ERROR",
            firestoreQueries: 0,
            docsRead: 0,
            durationMs: perfNow() - startPerf,
            isPayrollLock: true,
          });
          throw err;
        }
      }
    }

    // 3. Authoritative completeness-checked query against Firestore (fail-closed on any error or truncation)
    const fetchPromise = (async (): Promise<LockedCyclesResult> => {
      const colRef = firestoreSdk.collection(db, "payroll_cycles");
      const limitConstraint = (() => {
        try {
          return typeof firestoreSdk.limit === "function"
            ? [firestoreSdk.limit(PAYROLL_LOCK_SENTINEL_LIMIT)]
            : [];
        } catch {
          return [];
        }
      })();

      let queriesExecuted = 0;
      let docsRead = 0;

      const queryLockedByTenantField = async (
        tenantField: "business_id" | "businessId"
      ): Promise<{ docs: any[]; truncated: boolean }> => {
        const filteredQuery = firestoreSdk.query(
          colRef,
          firestoreSdk.where(tenantField, "==", biz),
          firestoreSdk.where("status", "in", [...LOCKED_PAYROLL_STATUSES]),
          ...limitConstraint
        );
        try {
          queriesExecuted += 1;
          const snap = await firestoreSdk.getDocs(filteredQuery);
          const docs = snap?.docs || [];
          docsRead += docs.length;
          return { docs, truncated: docs.length > PAYROLL_LOCK_MAX_COMPLETE };
        } catch (err) {
          // Only fall back to bounded single-field query when a composite index is missing.
          // Quota, permission, and network errors MUST fail closed immediately.
          if (!isMissingIndexError(err)) {
            throw err;
          }
          const singleFieldQuery = firestoreSdk.query(
            colRef,
            firestoreSdk.where(tenantField, "==", biz),
            ...limitConstraint
          );
          queriesExecuted += 1;
          const fallbackSnap = await firestoreSdk.getDocs(singleFieldQuery);
          const docs = fallbackSnap?.docs || [];
          docsRead += docs.length;
          // Check truncation on RAW docs BEFORE status filtering so >100 mixed DRAFT/LOCKED docs never hide a locked cycle
          return { docs, truncated: docs.length > PAYROLL_LOCK_MAX_COMPLETE };
        }
      };

      try {
        // Query BOTH canonical `business_id` and legacy `businessId` in parallel to eliminate mixed-schema blind spots
        const [snakeRes, camelRes] = await Promise.all([
          queryLockedByTenantField("business_id"),
          queryLockedByTenantField("businessId"),
        ]);

        const truncated = snakeRes.truncated || camelRes.truncated;
        const merged = new Map<string, LockedCycleDescriptor>();
        for (const d of [...snakeRes.docs, ...camelRes.docs]) {
          const desc = extractDescriptor(d.id, (d.data?.() || {}) as Record<string, any>, biz);
          if (desc) merged.set(desc.id, desc);
        }

        const cycles = Array.from(merged.values());
        if (truncated) {
          // NEVER cache a truncated result as complete
          this.cacheByBusiness.delete(biz);
        } else if (ttlMs > 0) {
          const fetchedAt = nowMs();
          this.cacheByBusiness.set(biz, {
            fetchedAt,
            expiresAt: fetchedAt + ttlMs,
            cycles,
          });
        }

        FirestoreReadTelemetry.record({
          operation,
          endpoint: options.endpoint,
          collection: "payroll_cycles",
          outcome: truncated ? "ERROR" : "FIRESTORE_READ",
          firestoreQueries: queriesExecuted,
          docsRead,
          durationMs: perfNow() - startPerf,
          isPayrollLock: true,
        });

        return { cycles, truncated };
      } catch (err: any) {
        const isQuota = isQuotaExceededError(err);
        if (isQuota) {
          // Engage non-critical background backoff WITHOUT bypassing fail-closed payroll lock!
          markFirestoreQuotaExceeded();
        }
        // Explicitly evict any stale cache on failure so we never drift
        this.cacheByBusiness.delete(biz);

        FirestoreReadTelemetry.record({
          operation,
          endpoint: options.endpoint,
          collection: "payroll_cycles",
          outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
          firestoreQueries: queriesExecuted,
          docsRead,
          durationMs: perfNow() - startPerf,
          isPayrollLock: true,
        });

        throw new Error(
          `Vérification du verrouillage de paie impossible (fail-closed): ${err?.message || "Erreur Firestore"}`
        );
      }
    })();

    if (!options.bypassCache) {
      this.inFlightByBusiness.set(biz, fetchPromise);
    }

    try {
      return await fetchPromise;
    } finally {
      if (this.inFlightByBusiness.get(biz) === fetchPromise) {
        this.inFlightByBusiness.delete(biz);
      }
    }
  }

  /**
   * Fetches complete locked payroll cycles for a tenant.
   * Strictly fail-closed: throws if Firestore fails OR if results are truncated (> 100 cycles).
   */
  public async getLockedCycles(
    businessId: string,
    options: VerifyPayrollLockOptions = {}
  ): Promise<LockedCycleDescriptor[]> {
    const { cycles, truncated } = await this.getLockedCyclesWithCompleteness(businessId, options);
    if (truncated) {
      FirestoreReadTelemetry.recordPayrollLockRejection(1);
      throw createTruncationError();
    }
    return cycles;
  }

  /**
   * Evaluates an array of locked cycle descriptors against a single date (YYYY-MM-DD).
   * Strictly fail-closed when a locked cycle has missing date bounds.
   */
  public evaluateDateAgainstCycles(
    lockedCycles: LockedCycleDescriptor[],
    dateStr: string,
    errorPrefix?: string
  ): void {
    const normalizedDate = toDateOnly(dateStr);
    if (!normalizedDate) {
      throw new Error(
        "Vérification du verrouillage de paie impossible (fail-closed): format de date invalide."
      );
    }

    for (const cycle of lockedCycles) {
      if (!cycle.startDate || !cycle.endDate) {
        throw new Error(
          `Vérification du verrouillage de paie impossible (fail-closed): bornes de dates manquantes sur le cycle verrouillé (${cycle.id || "unknown"}).`
        );
      }

      if (normalizedDate >= cycle.startDate && normalizedDate <= cycle.endDate) {
        FirestoreReadTelemetry.recordPayrollLockRejection(1);
        if (errorPrefix) {
          throw new Error(
            `${errorPrefix} : la période de paie du ${normalizedDate} est verrouillée/scellée (${cycle.status}).`
          );
        }
        throw new Error(
          `Période verrouillée: Impossible de modifier le pointage pour une période de paie clôturée ou verrouillée (Cycle: ${cycle.label}, Statut: ${cycle.status}).`
        );
      }
    }
  }

  /**
   * Verifies a single date is NOT inside any LOCKED/PESSIMISTIC_LOCKED/SEALED/PAID cycle.
   * If results are truncated (> 100 cycles), checks returned cycles first and then fails closed
   * rather than ever concluding the period is open.
   */
  public async verifyDateUnlocked(
    businessId: string,
    dateStr: string,
    options: VerifyPayrollLockOptions = {}
  ): Promise<void> {
    if (!businessId || !dateStr) {
      throw new Error(
        "Pointage refusé: Contexte entreprise ou date manquant pour vérification de période."
      );
    }
    const { cycles, truncated } = await this.getLockedCyclesWithCompleteness(businessId, options);
    this.evaluateDateAgainstCycles(cycles, dateStr, options.errorPrefix);
    if (truncated) {
      FirestoreReadTelemetry.recordPayrollLockRejection(1);
      throw createTruncationError();
    }
  }

  /**
   * Verifies a batch of dates against locked cycles with completeness guarantee.
   * Refuses fail-closed if results are truncated (> 100 cycles).
   */
  public async verifyDatesUnlocked(
    businessId: string,
    dates: string[],
    options: VerifyPayrollLockOptions = {}
  ): Promise<void> {
    const uniqueDates = Array.from(new Set(dates.filter(Boolean)));
    if (uniqueDates.length === 0) return;

    const { cycles, truncated } = await this.getLockedCyclesWithCompleteness(businessId, options);
    if (uniqueDates.length > 1) {
      FirestoreReadTelemetry.recordRedundantQueriesPrevented(uniqueDates.length - 1, true);
    }
    for (const d of uniqueDates) {
      this.evaluateDateAgainstCycles(cycles, d, options.errorPrefix);
    }
    if (truncated) {
      FirestoreReadTelemetry.recordPayrollLockRejection(1);
      throw createTruncationError();
    }
  }

  /**
   * Verifies a date range [startDate, endDate] does NOT overlap any locked payroll cycle (e.g. for leaves).
   * Strictly fail-closed on Firestore errors, missing locked-cycle bounds, or truncated query results.
   */
  public async verifyDateRangeUnlocked(
    businessId: string,
    startDate: string,
    endDate: string,
    options: VerifyPayrollLockOptions = {}
  ): Promise<void> {
    const normStart = toDateOnly(startDate);
    const normEnd = toDateOnly(endDate);
    if (!businessId || !normStart || !normEnd) {
      throw new Error(
        "Vérification du verrouillage de paie impossible (fail-closed): entreprise ou plage de dates manquante."
      );
    }

    const { cycles, truncated } = await this.getLockedCyclesWithCompleteness(businessId, options);
    for (const cycle of cycles) {
      if (!cycle.startDate || !cycle.endDate) {
        throw new Error(
          `Vérification du verrouillage de paie impossible (fail-closed): bornes de dates manquantes sur le cycle verrouillé (${cycle.id || "unknown"}).`
        );
      }
      if (normStart <= cycle.endDate && normEnd >= cycle.startDate) {
        FirestoreReadTelemetry.recordPayrollLockRejection(1);
        throw new Error(
          `Période verrouillée : le cycle de paie couvrant ces dates est déjà clôturé/scellé (${cycle.label}, Statut: ${cycle.status}).`
        );
      }
    }
    if (truncated) {
      FirestoreReadTelemetry.recordPayrollLockRejection(1);
      throw createTruncationError();
    }
  }
}

export const PayrollLockService = new PayrollLockServiceClass();
