import { collection, query, where, getDocs, orderBy, limit } from "firebase/firestore";
import { db } from "../lib/firebase";
import { resilientGetDocs } from "../utils/resilientFirestore";
import { PICFilters, RawPerformanceDataSet } from "../domains/performance/types";

export class PerformanceRepository {
  /**
   * Fetches raw multi-domain dataset required for Performance Intelligence Center
   * with server-side scoped queries where indexed, plus resilient fallback.
   */
  static async getPerformanceData(
    businessId: string,
    filters?: Partial<PICFilters>
  ): Promise<RawPerformanceDataSet> {
    const filterSummary = {
      period: filters?.period || "all",
      startDate: filters?.startDate || "unbounded",
      endDate: filters?.endDate || "unbounded",
      branchId: filters?.branchId || "ALL",
      departmentId: filters?.departmentId || "ALL",
      metricType: filters?.metricType || "all",
    };

    console.info(`[PIC] [PerformanceRepository] Fetching performance data for business: ${businessId}`, filterSummary);

    try {
      const empQuery = query(collection(db, "employees"), where("business_id", "==", businessId));
      const txQuery = query(collection(db, "ledger_transactions"), where("business_id", "==", businessId));
      const payrollQuery = query(collection(db, "payroll_records"), where("business_id", "==", businessId));
      const attendanceQuery = query(collection(db, "attendance_records"), where("business_id", "==", businessId));
      const logsQuery = query(collection(db, "attendance_logs"), where("business_id", "==", businessId));
      const branchQuery = query(collection(db, "branches"), where("business_id", "==", businessId));
      const deptQuery = query(collection(db, "departments"), where("business_id", "==", businessId));
      const snapQuery = query(collection(db, "analytics_snapshots"), where("business_id", "==", businessId));
      const invoicesQuery = collection(db, "businesses", businessId, "invoices");
      const cyclesQuery = query(collection(db, "payroll_cycles"), where("business_id", "==", businessId));
      const contractsQuery = query(collection(db, "employee_contracts"), where("business_id", "==", businessId));

      // Execute independent tenant-scoped queries in parallel; never silently mask permission/network errors as []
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
        resilientGetDocs(txQuery, `pic_tx_${businessId}`),
        resilientGetDocs(payrollQuery, `pic_payroll_${businessId}`),
        resilientGetDocs(attendanceQuery, `pic_attendance_${businessId}`),
        resilientGetDocs(logsQuery, `pic_logs_${businessId}`),
        resilientGetDocs(branchQuery, `pic_branch_${businessId}`),
        resilientGetDocs(deptQuery, `pic_dept_${businessId}`),
        resilientGetDocs(snapQuery, `pic_snap_${businessId}`),
        resilientGetDocs(invoicesQuery, `pic_invoices_${businessId}`),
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
      };
    } catch (error) {
      console.error(`[PIC] [PerformanceRepository] Error fetching performance dataset:`, error);
      throw error;
    }
  }

  /**
   * Fetches historical performance snapshots with optional date range bounds
   */
  static async getSnapshots(
    businessId: string,
    startDate?: string,
    endDate?: string
  ): Promise<any[]> {
    console.info(`[PIC] [PerformanceRepository] Fetching snapshots for ${businessId} (${startDate || "start"} -> ${endDate || "end"})`);
    try {
      const snapQuery = query(
        collection(db, "analytics_snapshots"),
        where("business_id", "==", businessId)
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
