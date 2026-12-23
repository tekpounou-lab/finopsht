import {
  collection,
  query,
  where,
  orderBy,
  limit,
  type QueryConstraint,
} from "firebase/firestore";
import { db } from "../lib/firebase";
import { resilientGetDocs } from "../utils/resilientFirestore";
import { PICFilters, RawPerformanceDataSet } from "../domains/performance/types";
import {
  buildPerformanceQueryBounds,
  type PerformanceQueryBounds,
} from "../domains/performance/utils/performanceFilterUtils";

export interface PerformanceQueryOptions {
  /**
   * When true (default) and a valid date range is provided, extends the lower
   * bound to include the matching N-1 comparative period while keeping the query
   * strictly bounded.
   */
  includePreviousPeriod?: boolean;
}

/**
 * Pure helper detecting any collection whose fetched document count reached or
 * exceeded its query limit (potential silent truncation).
 */
export function detectTruncatedCollections(
  counts: Record<string, number>,
  limits: Record<string, number>
): string[] {
  const truncated: string[] = [];
  for (const [name, count] of Object.entries(counts)) {
    const cap = limits[name];
    if (typeof cap === "number" && cap > 0 && count >= cap) {
      truncated.push(name);
    }
  }
  return truncated;
}

export class PerformanceRepository {
  /**
   * Pure helper exposing the exact bounded query plan for a given filter set.
   */
  static getQueryBounds(
    filters?: Partial<PICFilters>,
    options?: PerformanceQueryOptions
  ): PerformanceQueryBounds {
    return buildPerformanceQueryBounds(filters, options?.includePreviousPeriod ?? true);
  }

  /**
   * Fetches raw multi-domain dataset required for Performance Intelligence Center
   * with strictly bounded, tenant-scoped Firestore queries (period bounds + limits)
   * matching existing composite indexes in firestore.indexes.json.
   */
  static async getPerformanceData(
    businessId: string,
    filters?: Partial<PICFilters>,
    options?: PerformanceQueryOptions
  ): Promise<RawPerformanceDataSet> {
    if (!businessId || typeof businessId !== "string") {
      throw new Error("PerformanceRepository.getPerformanceData requires a valid businessId");
    }

    const bounds = this.getQueryBounds(filters, options);
    const cacheWindow = bounds.isBounded
      ? `${bounds.queryStartDate || "open"}_${bounds.queryEndDate || "open"}`
      : "all";
    const branchKey = filters?.branchId && filters.branchId !== "ALL" ? filters.branchId : "ALL";

    console.info(
      `[PIC] [PerformanceRepository] Fetching bounded performance data for business: ${businessId}`,
      {
        period: filters?.period || "all",
        currentRange: `${bounds.currentStartDate || "unbounded"} -> ${bounds.currentEndDate || "unbounded"}`,
        queryWindow: `${bounds.queryStartDate || "unbounded"} -> ${bounds.queryEndDate || "unbounded"}`,
        previousPeriod: bounds.previousPeriod
          ? `${bounds.previousPeriod.startDate} -> ${bounds.previousPeriod.endDate}`
          : "none",
        branchId: branchKey,
        departmentId: filters?.departmentId || "ALL",
      }
    );

    try {
      // Indexed bounded query on ledger_transactions: (business_id ASC, [branch_id ASC], date DESC)
      const txConstraints: QueryConstraint[] = [where("business_id", "==", businessId)];
      if (filters?.branchId && filters.branchId !== "ALL") {
        txConstraints.push(where("branch_id", "==", filters.branchId));
      }
      if (bounds.queryStartDate) txConstraints.push(where("date", ">=", bounds.queryStartDate));
      if (bounds.queryEndDate) txConstraints.push(where("date", "<=", bounds.queryEndDate));
      txConstraints.push(orderBy("date", "desc"), limit(bounds.limits.transactions));
      const txQuery = query(collection(db, "ledger_transactions"), ...txConstraints);

      // Indexed bounded query on attendance_logs: (business_id ASC, date DESC)
      const logsConstraints: QueryConstraint[] = [where("business_id", "==", businessId)];
      if (bounds.queryStartDate) logsConstraints.push(where("date", ">=", bounds.queryStartDate));
      if (bounds.queryEndDate) logsConstraints.push(where("date", "<=", bounds.queryEndDate));
      logsConstraints.push(orderBy("date", "desc"), limit(bounds.limits.attendanceLogs));
      const logsQuery = query(collection(db, "attendance_logs"), ...logsConstraints);

      // Indexed bounded query on analytics_snapshots: (business_id ASC, generatedAt DESC)
      const snapQuery = query(
        collection(db, "analytics_snapshots"),
        where("business_id", "==", businessId),
        orderBy("generatedAt", "desc"),
        limit(bounds.limits.snapshots)
      );

      // Tenant-scoped + bounded limit queries for master/subledger collections
      const empQuery = query(
        collection(db, "employees"),
        where("business_id", "==", businessId),
        limit(bounds.limits.employees)
      );
      const payrollQuery = query(
        collection(db, "payroll_records"),
        where("business_id", "==", businessId),
        limit(bounds.limits.payrollRecords)
      );
      const attendanceQuery = query(
        collection(db, "attendance_records"),
        where("business_id", "==", businessId),
        limit(bounds.limits.attendanceRecords)
      );
      const branchQuery = query(
        collection(db, "branches"),
        where("business_id", "==", businessId),
        limit(bounds.limits.branches)
      );
      const deptQuery = query(
        collection(db, "departments"),
        where("business_id", "==", businessId),
        limit(bounds.limits.departments)
      );
      const invoicesQuery = query(
        collection(db, "businesses", businessId, "invoices"),
        limit(bounds.limits.invoices)
      );
      const cyclesQuery = query(
        collection(db, "payroll_cycles"),
        where("business_id", "==", businessId),
        limit(bounds.limits.payrollCycles)
      );
      const contractsQuery = query(
        collection(db, "employee_contracts"),
        where("business_id", "==", businessId),
        limit(bounds.limits.contracts)
      );

      // Execute independent tenant-scoped bounded queries in parallel; never silently mask permission/network errors as []
      const [
        empSnap,
        txSnap,
        payrollSnap,
        attendanceSnap,
        logsSnap,
        branchSnap,
        deptSnap,
        snapSnap,
        invoicesSnap,
        cyclesSnap,
        contractsSnap,
      ] = await Promise.all([
        resilientGetDocs(empQuery, `pic_emp_${businessId}`),
        resilientGetDocs(txQuery, `pic_tx_${businessId}_${cacheWindow}`),
        resilientGetDocs(payrollQuery, `pic_payroll_${businessId}_${cacheWindow}`),
        resilientGetDocs(attendanceQuery, `pic_attendance_${businessId}_${cacheWindow}`),
        resilientGetDocs(logsQuery, `pic_logs_${businessId}_${cacheWindow}`),
        resilientGetDocs(branchQuery, `pic_branch_${businessId}`),
        resilientGetDocs(deptQuery, `pic_dept_${businessId}`),
        resilientGetDocs(snapQuery, `pic_snap_${businessId}`),
        resilientGetDocs(invoicesQuery, `pic_invoices_${businessId}_${cacheWindow}`),
        resilientGetDocs(cyclesQuery, `pic_cycles_${businessId}`),
        resilientGetDocs(contractsQuery, `pic_contracts_${businessId}`),
      ]);

      const employees = empSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const transactions = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const payrollRecords = payrollSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const branches = branchSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const departments = deptSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const snapshots = snapSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const invoices = invoicesSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const payrollCycles = cyclesSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const contracts = contractsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

      const attMap = new Map<string, any>();
      attendanceSnap.docs.forEach((d) => attMap.set(d.id, { id: d.id, ...d.data() }));
      logsSnap.docs.forEach((d) => {
        const existing = attMap.get(d.id);
        const data = d.data();
        if (!existing) {
          attMap.set(d.id, { id: d.id, ...data });
        } else {
          attMap.set(d.id, {
            ...existing,
            ...data,
            checkIn: data.checkIn || existing.checkIn,
            checkOut: data.checkOut || existing.checkOut,
            realHours: data.realHours ?? existing.realHours,
            status: data.status || existing.status,
          });
        }
      });
      const attendanceRecords = Array.from(attMap.values());

      const truncatedCollections = detectTruncatedCollections(
        {
          employees: empSnap.docs.length,
          transactions: txSnap.docs.length,
          payrollRecords: payrollSnap.docs.length,
          attendanceRecords: attendanceSnap.docs.length,
          attendanceLogs: logsSnap.docs.length,
          branches: branchSnap.docs.length,
          departments: deptSnap.docs.length,
          snapshots: snapSnap.docs.length,
          invoices: invoicesSnap.docs.length,
          payrollCycles: cyclesSnap.docs.length,
          contracts: contractsSnap.docs.length,
        },
        bounds.limits
      );
      const isTruncated = truncatedCollections.length > 0;
      if (isTruncated) {
        console.warn(
          `[PIC] [PerformanceRepository] Query limit reached for business ${businessId} — results may be incomplete:`,
          truncatedCollections
        );
      }

      return {
        employees,
        transactions,
        payrollRecords,
        attendanceRecords,
        branches,
        departments,
        snapshots,
        invoices,
        payrollCycles,
        contracts,
        isTruncated,
        truncatedCollections,
      };
    } catch (error) {
      console.error(`[PIC] [PerformanceRepository] Error fetching performance dataset:`, error);
      throw error;
    }
  }

  /**
   * Fetches historical performance snapshots with optional date range bounds.
   */
  static async getSnapshots(
    businessId: string,
    startDate?: string,
    endDate?: string
  ): Promise<any[]> {
    console.info(
      `[PIC] [PerformanceRepository] Fetching snapshots for ${businessId} (${startDate || "start"} -> ${endDate || "end"})`
    );
    try {
      const snapQuery = query(
        collection(db, "analytics_snapshots"),
        where("business_id", "==", businessId),
        orderBy("generatedAt", "desc"),
        limit(200)
      );
      const snapSnap = await resilientGetDocs(snapQuery, `pic_snapshots_${businessId}`);
      let records = snapSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

      if (startDate) {
        records = records.filter((r: any) => (r.snapshotDate || r.generatedAt || "") >= startDate);
      }
      if (endDate) {
        records = records.filter((r: any) => (r.snapshotDate || r.generatedAt || "") <= endDate);
      }

      console.info(`[PIC] [PerformanceRepository] Retrieved ${records.length} snapshots matching filters`);
      return records;
    } catch (error) {
      console.warn(`[PIC] [PerformanceRepository] Snapshot fetch warning:`, error);
      return [];
    }
  }
}
