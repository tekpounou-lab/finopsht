import { collection, query, where, getDocs, limit } from "firebase/firestore";
import { db, handleFirestoreError, OperationType } from "../../lib/firebase";
import { PerformanceService } from "../performance/PerformanceService";
import { isOperationalEmployee } from "../workforce/EmployeeEligibilityService";
import { FirestoreReadTelemetry } from "../observability/FirestoreReadTelemetry";
import { isQuotaExceededError, markFirestoreQuotaExceeded } from "../../utils/resilientFirestore";

export interface DashboardMetricsDTO {
  activeEmployeesCount: number;
  pendingLeavesCount: number;
  recentCyclesCount: number;
  pendingInvitationsCount: number;
}

interface CacheEntry {
  data: DashboardMetricsDTO;
  expiry: number;
}

export class DashboardQueryService {
  private static cache = new Map<string, CacheEntry>();
  private static inFlight = new Map<string, Promise<DashboardMetricsDTO>>();
  private static TTL_MS = 60_000; // 60s

  public static invalidateCache(businessId?: string) {
    if (businessId) {
      this.cache.delete(businessId);
      this.inFlight.delete(businessId);
    } else {
      this.cache.clear();
      this.inFlight.clear();
    }
  }

  /**
   * Fetches high-level counts and totals for executive dashboard cards.
   * Deduplicates concurrent identical requests and enforces bounded query limits.
   */
  public static async queryMetrics(businessId: string): Promise<DashboardMetricsDTO> {
    if (!businessId) {
      return {
        activeEmployeesCount: 0,
        pendingLeavesCount: 0,
        recentCyclesCount: 0,
        pendingInvitationsCount: 0
      };
    }

    const started = Date.now();
    const cached = this.cache.get(businessId);
    if (cached && cached.expiry > Date.now()) {
      FirestoreReadTelemetry.record({
        operation: "dashboard.queryMetrics",
        collection: "dashboard_metrics",
        outcome: "FRESH_CACHE_HIT",
        firestoreQueries: 0,
        docsRead: 0,
        durationMs: Date.now() - started,
      });
      return cached.data;
    }

    const existing = this.inFlight.get(businessId);
    if (existing) {
      const res = await existing;
      FirestoreReadTelemetry.record({
        operation: "dashboard.queryMetrics",
        collection: "dashboard_metrics",
        outcome: "IN_FLIGHT_COALESCED",
        firestoreQueries: 0,
        docsRead: 0,
        durationMs: Date.now() - started,
      });
      return res;
    }

    const fetchPromise = PerformanceService.trackExecution("query", `DashboardMetrics:${businessId}`, async () => {
      try {
        const qEmps = query(
          collection(db, "employees"),
          where("business_id", "==", businessId),
          where("status", "==", "ACTIVE"),
          limit(500)
        );

        const qLeaveRequests = query(
          collection(db, "leave_requests"),
          where("business_id", "==", businessId),
          where("status", "==", "PENDING"),
          limit(300)
        );

        const qLegacyLeaves = query(
          collection(db, "leaves"),
          where("business_id", "==", businessId),
          where("status", "==", "PENDING"),
          limit(300)
        );

        const qCycles = query(
          collection(db, "payroll_cycles"),
          where("business_id", "==", businessId),
          limit(200)
        );

        const qInvites = query(
          collection(db, "invitations"),
          where("business_id", "==", businessId),
          where("status", "==", "PENDING"),
          limit(300)
        );

        const [empsSnap, leaveRequestsSnap, legacyLeavesSnap, cyclesSnap, invitesSnap] = await Promise.all([
          getDocs(qEmps),
          getDocs(qLeaveRequests),
          getDocs(qLegacyLeaves),
          getDocs(qCycles),
          getDocs(qInvites)
        ]);

        // Deduplicate canonical `leave_requests` and historical `leaves` by document ID to prevent double counting
        const pendingLeaveIds = new Set<string>();
        for (const d of leaveRequestsSnap.docs) pendingLeaveIds.add(d.id);
        for (const d of legacyLeavesSnap.docs) pendingLeaveIds.add(d.id);

        const totalDocs =
          empsSnap.docs.length +
          leaveRequestsSnap.docs.length +
          legacyLeavesSnap.docs.length +
          cyclesSnap.docs.length +
          invitesSnap.docs.length;

        FirestoreReadTelemetry.record({
          operation: "dashboard.queryMetrics",
          collection: "dashboard_metrics",
          outcome: "FIRESTORE_READ",
          firestoreQueries: 5,
          docsRead: totalDocs,
          durationMs: Date.now() - started,
        });

        const metrics: DashboardMetricsDTO = {
          activeEmployeesCount: empsSnap.docs.filter((d) => isOperationalEmployee(d.data())).length,
          pendingLeavesCount: pendingLeaveIds.size,
          recentCyclesCount: cyclesSnap.docs.filter((d) => !(d.data() as any).deleted && (d.data() as any).deleted !== "true").length,
          pendingInvitationsCount: invitesSnap.size
        };

        this.cache.set(businessId, {
          data: metrics,
          expiry: Date.now() + this.TTL_MS
        });

        return metrics;
      } catch (error) {
        const isQuota = isQuotaExceededError(error);
        if (isQuota) markFirestoreQuotaExceeded();
        FirestoreReadTelemetry.record({
          operation: "dashboard.queryMetrics",
          collection: "dashboard_metrics",
          outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
          firestoreQueries: 4,
          docsRead: 0,
          durationMs: Date.now() - started,
        });
        handleFirestoreError(error, OperationType.LIST, "dashboard_metrics");
        throw error;
      }
    });

    this.inFlight.set(businessId, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      if (this.inFlight.get(businessId) === fetchPromise) {
        this.inFlight.delete(businessId);
      }
    }
  }
}
