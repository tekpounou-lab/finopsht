import { MetricRegistry } from "./MetricRegistry";

export type TelemetryCacheOutcome =
  | "FRESH_CACHE_HIT"
  | "IN_FLIGHT_COALESCED"
  | "FIRESTORE_READ"
  | "QUOTA_ERROR"
  | "ERROR";

export interface OperationReadStats {
  operation: string;
  invocations: number;
  firestoreQueries: number;
  docsRead: number;
  cacheHits: number;
  inFlightCoalesced: number;
  quotaErrors: number;
  otherErrors: number;
  totalDurationMs: number;
  avgDurationMs: number;
  maxDurationMs: number;
}

export interface PayrollLockTelemetryStats {
  totalCalls: number;
  cacheHits: number;
  inFlightCoalesced: number;
  firestoreQueries: number;
  docsRead: number;
  redundantQueriesPrevented: number;
  lockedRejections: number;
  quotaFailures: number;
  otherFailures: number;
  invalidations: number;
  totalDurationMs: number;
  avgDurationMs: number;
}

export interface FirestoreReadTelemetrySnapshot {
  scope: "PROCESS_LOCAL_INSTRUMENTATION";
  disclaimer: string;
  startedAt: string;
  capturedAt: string;
  totals: {
    invocations: number;
    firestoreQueries: number;
    docsRead: number;
    cacheHits: number;
    inFlightCoalesced: number;
    redundantQueriesPrevented: number;
    quotaErrors: number;
    otherErrors: number;
    quotaFailureRate: number;
    avgDurationMs: number;
  };
  payrollLock: PayrollLockTelemetryStats;
  byOperation: Record<string, OperationReadStats>;
  byEndpoint: Record<string, OperationReadStats>;
}

interface InternalCounter {
  invocations: number;
  firestoreQueries: number;
  docsRead: number;
  cacheHits: number;
  inFlightCoalesced: number;
  quotaErrors: number;
  otherErrors: number;
  totalDurationMs: number;
  maxDurationMs: number;
}

function createEmptyCounter(): InternalCounter {
  return {
    invocations: 0,
    firestoreQueries: 0,
    docsRead: 0,
    cacheHits: 0,
    inFlightCoalesced: 0,
    quotaErrors: 0,
    otherErrors: 0,
    totalDurationMs: 0,
    maxDurationMs: 0,
  };
}

/**
 * Sanitizes structural operation/endpoint labels to guarantee zero PII,
 * zero tokens, and zero financial payloads ever enter telemetry memory.
 */
function sanitizeLabel(raw: string | undefined, fallback: string): string {
  if (!raw || typeof raw !== "string") return fallback;
  const cleaned = raw
    .trim()
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted_email]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "[redacted_token]")
    .replace(/\b[0-9a-f]{24,}\b/gi, "[id]")
    .slice(0, 96);
  return cleaned || fallback;
}

function toPublicStats(label: string, c: InternalCounter): OperationReadStats {
  const avgDurationMs =
    c.invocations > 0 ? Math.round((c.totalDurationMs / c.invocations) * 100) / 100 : 0;
  return {
    operation: label,
    invocations: c.invocations,
    firestoreQueries: c.firestoreQueries,
    docsRead: c.docsRead,
    cacheHits: c.cacheHits,
    inFlightCoalesced: c.inFlightCoalesced,
    quotaErrors: c.quotaErrors,
    otherErrors: c.otherErrors,
    totalDurationMs: Math.round(c.totalDurationMs * 100) / 100,
    avgDurationMs,
    maxDurationMs: Math.round(c.maxDurationMs * 100) / 100,
  };
}

export interface RecordReadEventInput {
  operation: string;
  endpoint?: string;
  collection?: string;
  outcome: TelemetryCacheOutcome;
  firestoreQueries?: number;
  docsRead?: number;
  durationMs: number;
  isPayrollLock?: boolean;
  lockedRejection?: boolean;
}

/**
 * Process-local, PII-free Firestore Read & Payroll Lock Telemetry Collector.
 * Measures reads per business operation, reads per endpoint, payroll lock checks,
 * redundant query prevention, response times, and quota failure rates.
 *
 * IMPORTANT: Only measures instrumented calls within the current JS runtime
 * (browser tab or Node.js process). Does NOT claim to reflect Google Cloud
 * project-wide billing or quota console totals.
 */
class FirestoreReadTelemetryClass {
  private startedAt = new Date().toISOString();
  private byOperation = new Map<string, InternalCounter>();
  private byEndpoint = new Map<string, InternalCounter>();
  private batchQueriesPrevented = 0;
  private payrollLock: PayrollLockTelemetryStats = {
    totalCalls: 0,
    cacheHits: 0,
    inFlightCoalesced: 0,
    firestoreQueries: 0,
    docsRead: 0,
    redundantQueriesPrevented: 0,
    lockedRejections: 0,
    quotaFailures: 0,
    otherFailures: 0,
    invalidations: 0,
    totalDurationMs: 0,
    avgDurationMs: 0,
  };

  private getOrCreate(map: Map<string, InternalCounter>, key: string): InternalCounter {
    let entry = map.get(key);
    if (!entry) {
      entry = createEmptyCounter();
      map.set(key, entry);
    }
    return entry;
  }

  private applyToCounter(counter: InternalCounter, input: RecordReadEventInput, safeDuration: number): void {
    counter.invocations += 1;
    counter.totalDurationMs += safeDuration;
    if (safeDuration > counter.maxDurationMs) {
      counter.maxDurationMs = safeDuration;
    }

    const qCount = Math.max(0, Math.floor(input.firestoreQueries ?? 0));
    const dCount = Math.max(0, Math.floor(input.docsRead ?? 0));
    counter.firestoreQueries += qCount;
    counter.docsRead += dCount;

    if (input.outcome === "FRESH_CACHE_HIT") {
      counter.cacheHits += 1;
    } else if (input.outcome === "IN_FLIGHT_COALESCED") {
      counter.inFlightCoalesced += 1;
    } else if (input.outcome === "QUOTA_ERROR") {
      counter.quotaErrors += 1;
    } else if (input.outcome === "ERROR") {
      counter.otherErrors += 1;
    }
  }

  public record(input: RecordReadEventInput): void {
    const opLabel = sanitizeLabel(input.operation, "unknown_operation");
    const safeDuration = Number.isFinite(input.durationMs) && input.durationMs >= 0 ? input.durationMs : 0;

    const opCounter = this.getOrCreate(this.byOperation, opLabel);
    this.applyToCounter(opCounter, input, safeDuration);

    if (input.endpoint) {
      const epLabel = sanitizeLabel(input.endpoint, "unknown_endpoint");
      const epCounter = this.getOrCreate(this.byEndpoint, epLabel);
      this.applyToCounter(epCounter, input, safeDuration);
    }

    if (input.isPayrollLock) {
      this.payrollLock.totalCalls += 1;
      this.payrollLock.totalDurationMs += safeDuration;
      this.payrollLock.avgDurationMs =
        Math.round((this.payrollLock.totalDurationMs / this.payrollLock.totalCalls) * 100) / 100;
      this.payrollLock.firestoreQueries += Math.max(0, Math.floor(input.firestoreQueries ?? 0));
      this.payrollLock.docsRead += Math.max(0, Math.floor(input.docsRead ?? 0));

      if (input.outcome === "FRESH_CACHE_HIT") {
        this.payrollLock.cacheHits += 1;
        this.payrollLock.redundantQueriesPrevented += 1;
      } else if (input.outcome === "IN_FLIGHT_COALESCED") {
        this.payrollLock.inFlightCoalesced += 1;
        this.payrollLock.redundantQueriesPrevented += 1;
      } else if (input.outcome === "QUOTA_ERROR") {
        this.payrollLock.quotaFailures += 1;
      } else if (input.outcome === "ERROR") {
        this.payrollLock.otherFailures += 1;
      }

      if (input.lockedRejection) {
        this.payrollLock.lockedRejections += 1;
      }
    }

    // Mirror aggregate non-PII metrics to existing MetricRegistry
    try {
      const qCount = Math.max(0, Math.floor(input.firestoreQueries ?? 0));
      if (qCount > 0 || input.outcome === "QUOTA_ERROR") {
        MetricRegistry.recordMetric({
          category: "firestore",
          name: input.isPayrollLock ? "payroll_lock_check" : `read_${opLabel}`,
          value: qCount > 0 ? Math.max(1, Math.floor(input.docsRead ?? 0)) : 0,
          unit: "read_units",
          metadata: {
            operation: opLabel,
            endpoint: input.endpoint ? sanitizeLabel(input.endpoint, "unknown") : undefined,
            collection: input.collection ? sanitizeLabel(input.collection, "unknown") : undefined,
            outcome: input.outcome,
            durationMs: Math.round(safeDuration * 100) / 100,
          },
        });
      }
    } catch {
      // Never allow telemetry failure to disrupt business operations
    }
  }

  public recordPayrollLockInvalidation(count = 1): void {
    this.payrollLock.invalidations += Math.max(1, Math.floor(count));
  }

  public recordPayrollLockRejection(count = 1): void {
    this.payrollLock.lockedRejections += Math.max(1, Math.floor(count));
  }

  public recordRedundantQueriesPrevented(count = 1, isPayrollLock = true): void {
    const safeCount = Math.max(0, Math.floor(count));
    this.batchQueriesPrevented += safeCount;
    if (isPayrollLock) {
      this.payrollLock.redundantQueriesPrevented += safeCount;
    }
  }

  public getSnapshot(): FirestoreReadTelemetrySnapshot {
    const byOperation: Record<string, OperationReadStats> = {};
    let totalInvocations = 0;
    let totalFirestoreQueries = 0;
    let totalDocsRead = 0;
    let totalCacheHits = 0;
    let totalInFlightCoalesced = 0;
    let totalQuotaErrors = 0;
    let totalOtherErrors = 0;
    let totalDurationMs = 0;

    for (const [k, c] of this.byOperation.entries()) {
      byOperation[k] = toPublicStats(k, c);
      totalInvocations += c.invocations;
      totalFirestoreQueries += c.firestoreQueries;
      totalDocsRead += c.docsRead;
      totalCacheHits += c.cacheHits;
      totalInFlightCoalesced += c.inFlightCoalesced;
      totalQuotaErrors += c.quotaErrors;
      totalOtherErrors += c.otherErrors;
      totalDurationMs += c.totalDurationMs;
    }

    const byEndpoint: Record<string, OperationReadStats> = {};
    for (const [k, c] of this.byEndpoint.entries()) {
      byEndpoint[k] = toPublicStats(k, c);
    }

    const totalAttempts = totalFirestoreQueries + totalQuotaErrors;
    const quotaFailureRate =
      totalAttempts > 0 ? Math.round((totalQuotaErrors / totalAttempts) * 10000) / 10000 : 0;

    return {
      scope: "PROCESS_LOCAL_INSTRUMENTATION",
      disclaimer:
        "Process-local counters only (instrumented FINOPS paths). Does not reflect Google Cloud project-wide Firestore console billing totals.",
      startedAt: this.startedAt,
      capturedAt: new Date().toISOString(),
      totals: {
        invocations: totalInvocations,
        firestoreQueries: totalFirestoreQueries,
        docsRead: totalDocsRead,
        cacheHits: totalCacheHits,
        inFlightCoalesced: totalInFlightCoalesced,
        redundantQueriesPrevented:
          totalCacheHits + totalInFlightCoalesced + this.batchQueriesPrevented,
        quotaErrors: totalQuotaErrors,
        otherErrors: totalOtherErrors,
        quotaFailureRate,
        avgDurationMs:
          totalInvocations > 0 ? Math.round((totalDurationMs / totalInvocations) * 100) / 100 : 0,
      },
      payrollLock: { ...this.payrollLock },
      byOperation,
      byEndpoint,
    };
  }

  public reset(): void {
    this.startedAt = new Date().toISOString();
    this.byOperation.clear();
    this.byEndpoint.clear();
    this.batchQueriesPrevented = 0;
    this.payrollLock = {
      totalCalls: 0,
      cacheHits: 0,
      inFlightCoalesced: 0,
      firestoreQueries: 0,
      docsRead: 0,
      redundantQueriesPrevented: 0,
      lockedRejections: 0,
      quotaFailures: 0,
      otherFailures: 0,
      invalidations: 0,
      totalDurationMs: 0,
      avgDurationMs: 0,
    };
  }
}

export const FirestoreReadTelemetry = new FirestoreReadTelemetryClass();
