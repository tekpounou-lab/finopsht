import * as firestoreSdk from "firebase/firestore";
import { 
  collection, 
  query, 
  where, 
  getDocs, 
  doc, 
  getDoc, 
  setDoc, 
  updateDoc,
  deleteDoc,
  serverTimestamp, 
  writeBatch 
} from "firebase/firestore";
import { db, auth, handleFirestoreError, OperationType } from "../lib/firebase";
import { safeFetchJson } from "../utils/safeFetch";
import { PayrollInputSnapshotRepository } from "./PayrollInputSnapshotRepository";
import {
  periodsOverlapInclusive,
  isCycleActiveForOverlap,
} from "../domains/payroll/services/PayrollGovernanceEngine";
import { PayrollCycle, Payslip, LedgerTransaction, ForensicLog, Employee, PayrollRecord } from "../types";
import { MessageQueue } from "../modules/runtime/EnterpriseMessageQueue";
import { RuntimeEvent } from "../modules/runtime/types";
import { EventBus } from "../modules/runtime/EventBus";
import { PaginatedRepository, PaginatedResult } from "./PaginatedRepository";
import { PayrollService } from "../services/payroll/PayrollService";
import { PayrollLockService } from "../services/payroll/PayrollLockService";
import { ForensicLogRepository } from "./ForensicLogRepository";
import { LedgerRepository } from "./LedgerRepository";
import { FinopsException } from "../modules/runtime/FinopsException";
import { hasPermission } from "../permissions/role.permissions";
import { FirestoreReadTelemetry } from "../services/observability/FirestoreReadTelemetry";
import { isQuotaExceededError, markFirestoreQuotaExceeded } from "../utils/resilientFirestore";

function guardedLimit(count: number) {
  try {
    return typeof (firestoreSdk as any).limit === "function" ? [(firestoreSdk as any).limit(count)] : [];
  } catch {
    return [];
  }
}

export interface SealPayrollParams {
  cycle: PayrollCycle;
  payslips: Payslip[];
  ledgerTransactions: LedgerTransaction[];
  forensicLog: ForensicLog;
  userRole?: string;
  actorRole?: string;
  currentUser?: { id?: string; name?: string; role?: string };
  firestoreAdmin?: any;
}

export interface RollbackPayrollParams {
  cycle: PayrollCycle;
  reversalTransactions: LedgerTransaction[];
  forensicLog: ForensicLog;
  rollbackReason: string;
  userId: string;
}

export const PayrollRepository = {
  /**
   * Fetches all payroll cycles for a business tenant from Firestore.
   */
  async listCyclesByBusiness(businessId: string): Promise<PayrollCycle[]> {
    if (!businessId) return [];
    const started = Date.now();
    try {
      const q = query(
        collection(db, "payroll_cycles"),
        where("business_id", "==", businessId),
        ...guardedLimit(200)
      );
      const snap = await getDocs(q);
      FirestoreReadTelemetry.record({
        operation: "payroll.listCyclesByBusiness",
        collection: "payroll_cycles",
        outcome: "FIRESTORE_READ",
        firestoreQueries: 1,
        docsRead: snap.docs.length,
        durationMs: Date.now() - started,
      });
      return snap.docs
        .map(d => ({ id: d.id, ...d.data() } as PayrollCycle))
        .filter(c => !(c as any).deleted && (c as any).deleted !== "true");
    } catch (error) {
      const isQuota = isQuotaExceededError(error);
      if (isQuota) markFirestoreQuotaExceeded();
      FirestoreReadTelemetry.record({
        operation: "payroll.listCyclesByBusiness",
        collection: "payroll_cycles",
        outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
        firestoreQueries: 1,
        docsRead: 0,
        durationMs: Date.now() - started,
      });
      console.warn("[PayrollRepository] Failed to fetch cycles list (quota/offline fallback):", error);
      return [];
    }
  },

  /**
   * Fetches payroll cycles with cursor-based pagination.
   */
  async listCyclesByBusinessPaginated(
    businessId: string,
    options: { pageSize?: number; lastDoc?: any } = {}
  ): Promise<PaginatedResult<PayrollCycle>> {
    if (!businessId) {
      return { items: [], lastDoc: null, hasMore: false, totalFetched: 0 };
    }

    return await PaginatedRepository.getPaginated<PayrollCycle>({
      collectionPath: "payroll_cycles",
      constraints: [where("business_id", "==", businessId)],
      pageSize: options.pageSize || 25,
      lastDoc: options.lastDoc,
      orderByField: "startDate",
      orderDirection: "desc",
      transform: (d) => ({ id: d.id, ...d.data() } as PayrollCycle)
    });
  },

  /**
   * Fetches a single payroll cycle by ID.
   */
  async getCycleById(cycleId: string): Promise<PayrollCycle | null> {
    if (!cycleId) return null;
    const path = `payroll_cycles/${cycleId}`;
    try {
      const ref = doc(db, "payroll_cycles", cycleId);
      const snap = await getDoc(ref);
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() } as PayrollCycle;
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, path);
      return null;
    }
  },

  /**
   * Creates a new payroll cycle.
   */
  async createCycle(cycle: PayrollCycle): Promise<void> {
    if (!cycle.business_id) {
      throw new Error("Multi-Tenancy Violation: business_id is strictly required for PayrollCycle.");
    }

    // Deduplication check: verify no cycle with the same name exists for this business
    const targetName = (cycle.cycleName || cycle.label || "").trim();
    if (targetName) {
      try {
        const existingCycles = await this.listCyclesByBusiness(cycle.business_id);
        const duplicate = existingCycles.find(
          (c) => (c.cycleName || c.label || "").trim().toLowerCase() === targetName.toLowerCase()
        );
        if (duplicate) {
          throw new FinopsException(
            `Un cycle de paie nommé "${targetName}" existe déjà pour cette entreprise.`,
            {
              businessId: cycle.business_id,
              actorId: "system",
              module: "PAYROLL",
              operation: "createCycle",
              correlationId: `create_cycle_${cycle.id}`,
              severity: "HIGH",
              errorCode: "CYCLE_ALREADY_EXISTS",
              cycleName: targetName,
            }
          );
        }
      } catch (err: any) {
        if (err instanceof FinopsException) throw err;
        console.warn("[PayrollRepository] Skipping deduplication check due to quota or network issue:", err);
      }
    }

    const event: RuntimeEvent = {
      eventId: `evt_pay_cycle_created_${cycle.id}_${Date.now()}`,
      correlationId: `corr_pay_${cycle.id}`,
      businessId: cycle.business_id,
      module: "PAYROLL",
      aggregate: "PayrollCycle",
      type: "PAYROLL_CYCLE_CREATED",
      eventType: "PAYROLL_CYCLE_CREATED",
      source: "PayrollRepository",
      payload: {
        cycleId: cycle.id,
        cycleName: cycle.cycleName,
        startDate: cycle.startDate,
        endDate: cycle.endDate,
        business_id: cycle.business_id
      },
      version: "1.0.0",
      status: "PENDING",
      timestamp: new Date().toISOString()
    };

    try {
      // LOT R2-A1 / R2-A2: Fix non-existent this.getCycles() -> listCyclesByBusiness(),
      // and route browser creations through authoritative POST /api/payroll/cycles (transactional server locks).
      if (typeof window !== "undefined" && auth?.currentUser) {
        const idempotencyKey = `cyc_create_${cycle.business_id}_${cycle.id}`;
        await safeFetchJson("/api/payroll/cycles", {
          method: "POST",
          credentials: "include",
          headers: {
            "x-idempotency-key": idempotencyKey,
          },
          body: JSON.stringify({
            ...cycle,
            businessId: cycle.business_id,
          }),
        });
        PayrollLockService.invalidateBusiness(cycle.business_id);
        return;
      }

      if (cycle.startDate && cycle.endDate) {
        const existingCycles = await this.listCyclesByBusiness(cycle.business_id);
        const overlapping = existingCycles.find(
          (c) =>
            c.id !== cycle.id &&
            isCycleActiveForOverlap(c) &&
            c.startDate &&
            c.endDate &&
            String((c as any).currency || "HTG").toUpperCase() ===
              String((cycle as any).currency || "HTG").toUpperCase() &&
            periodsOverlapInclusive(cycle.startDate, cycle.endDate, c.startDate, c.endDate)
        );
        if (overlapping) {
          throw new Error(
            `PAYROLL_PERIOD_OVERLAP: La période ${cycle.startDate}..${cycle.endDate} chevauche le cycle actif ${overlapping.id} (${overlapping.startDate}..${overlapping.endDate}).`
          );
        }
      }

      await MessageQueue.persistAndPublishWithBatch(
        cycle.business_id,
        (batch) => {
          const verifiedUid = auth?.currentUser?.uid || undefined;
          const canonicalInitiator = verifiedUid || (cycle as any).createdBy || cycle.generated_by || undefined;
          const ref = doc(db, "payroll_cycles", cycle.id);
          batch.set(ref, {
            ...cycle,
            ...(canonicalInitiator ? { createdBy: canonicalInitiator, generated_by: canonicalInitiator } : {}),
            created_at: serverTimestamp(),
            updated_at: serverTimestamp()
          });
        },
        event
      );

      PayrollLockService.invalidateBusiness(cycle.business_id);

      try {
        EventBus.publish(event);
      } catch (busErr) {
        console.warn("[PayrollRepository] EventBus publish warning:", busErr);
      }
    } catch (error: any) {
      const errStr = String(error?.message || error || "");
      if (
        errStr.includes("Quota limit exceeded") ||
        errStr.includes("RESOURCE_EXHAUSTED") ||
        errStr.includes("quota") ||
        errStr.includes("Quota limite")
      ) {
        console.warn("[PayrollRepository] Quota limit exceeded during saveCycle. Local state preserved.", error);
        return;
      }
      handleFirestoreError(error, OperationType.WRITE, `payroll_cycles/${cycle.id}`);
    }
  },

  /**
   * Updates an existing payroll cycle.
   */
  async updateCycle(cycleId: string, updates: Partial<PayrollCycle> & { business_id: string }): Promise<void> {
    if (!updates.business_id) {
      throw new Error("Multi-Tenancy Violation: business_id is required to update PayrollCycle.");
    }

    const ref = doc(db, "payroll_cycles", cycleId);

    // PAY-INT-002: Check cycle immutability before updating (fail-closed on any Firestore error)
    const immutabilityStart = Date.now();
    let existingBusinessId: string | undefined;
    try {
      const existingSnap = await getDoc(ref);
      FirestoreReadTelemetry.record({
        operation: "payroll.updateCycle.immutabilityCheck",
        collection: "payroll_cycles",
        outcome: "FIRESTORE_READ",
        firestoreQueries: 1,
        docsRead: existingSnap.exists() ? 1 : 0,
        durationMs: Date.now() - immutabilityStart,
        isPayrollLock: true,
      });
      if (existingSnap.exists()) {
        const existingData = existingSnap.data() as PayrollCycle;
        existingBusinessId = existingData.business_id || (existingData as any).businessId;
        if (existingData.business_id && existingData.business_id !== updates.business_id) {
          throw new Error(`[MultiTenancyViolation] Cycle ${cycleId} belongs to business '${existingData.business_id}', cannot update under '${updates.business_id}'.`);
        }
        if (["SEALED", "LOCKED", "VALIDATED", "PAID"].includes(existingData.status)) {
          const isReopenAttempt = updates.status === "REOPEN_REQUESTED" || updates.status === "DRAFT";
          if (!isReopenAttempt) {
            throw new Error(`[CycleImmutabilityViolation] Payroll cycle ${cycleId} is in protected status '${existingData.status}' and cannot be modified.`);
          }
        }
      }
    } catch (checkErr: any) {
      if (checkErr.message?.includes("CycleImmutabilityViolation") || checkErr.message?.includes("MultiTenancyViolation")) {
        throw checkErr;
      }
      const isQuota = isQuotaExceededError(checkErr);
      if (isQuota) {
        markFirestoreQuotaExceeded();
      }
      FirestoreReadTelemetry.record({
        operation: "payroll.updateCycle.immutabilityCheck",
        collection: "payroll_cycles",
        outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
        firestoreQueries: 1,
        docsRead: 0,
        durationMs: Date.now() - immutabilityStart,
        isPayrollLock: true,
      });
      // Fail-closed: never proceed with a cycle mutation if immutability cannot be verified
      throw new Error(
        `Vérification du verrouillage de paie impossible (fail-closed): ${checkErr?.message || (isQuota ? "Quota limit exceeded" : "Firestore indisponible")}`
      );
    }

    try {
      await setDoc(ref, {
        ...updates,
        updated_at: serverTimestamp()
      }, { merge: true });
      const targetBizId = updates.business_id || existingBusinessId;
      if (targetBizId) {
        PayrollLockService.invalidateBusiness(targetBizId);
      } else {
        PayrollLockService.invalidateAll();
      }

      // If excludedEmployeeIds are updated, clean up existing records for those employees
      if (Array.isArray(updates.excludedEmployeeIds) && updates.excludedEmployeeIds.length > 0) {
        try {
          let snap = await getDocs(query(
            collection(db, "payroll_records"),
            where("business_id", "==", updates.business_id),
            where("cycleId", "==", cycleId)
          ));

          if (snap.empty) {
            snap = await getDocs(query(
              collection(db, "payroll_records"),
              where("business_id", "==", updates.business_id),
              where("payroll_cycle_id", "==", cycleId)
            ));
          }

          for (const d of snap.docs) {
            const recData = d.data();
            if (updates.excludedEmployeeIds.includes(recData.employeeId || recData.employee_id)) {
              await updateDoc(d.ref, {
                deleted: true,
                isExcluded: true,
                deleted_at: serverTimestamp()
              }).catch(() => {});
            }
          }
        } catch (err) {
          console.warn("[PayrollRepository] Cleaning excluded employee records had error:", err);
        }
      }
    } catch (error: any) {
      const errStr = String(error?.message || error || "");
      if (
        errStr.includes("Quota limit exceeded") || 
        errStr.includes("RESOURCE_EXHAUSTED") || 
        errStr.includes("quota") ||
        errStr.includes("Missing or insufficient permissions") ||
        errStr.includes("permission")
      ) {
        console.warn("[PayrollRepository] Firestore quota/permission notice during updateCycle. Applied locally.", error);
        return;
      }
      handleFirestoreError(error, OperationType.WRITE, `payroll_cycles/${cycleId}`);
    }
  },

  /**
   * Fetches all payroll records for a business tenant from Firestore (/payroll_records).
   */
  async getPayrollRecords(businessId: string): Promise<PayrollRecord[]> {
    if (!businessId) return [];
    const started = Date.now();
    let queries = 0;
    try {
      queries += 1;
      let snap = await getDocs(
        query(
          collection(db, "payroll_records"),
          where("business_id", "==", businessId),
          ...guardedLimit(500)
        )
      );
      if (snap.empty) {
        queries += 1;
        snap = await getDocs(
          query(
            collection(db, "payroll_records"),
            where("businessId", "==", businessId),
            ...guardedLimit(500)
          )
        );
      }
      FirestoreReadTelemetry.record({
        operation: "payroll.getPayrollRecords",
        collection: "payroll_records",
        outcome: "FIRESTORE_READ",
        firestoreQueries: queries,
        docsRead: snap.docs.length,
        durationMs: Date.now() - started,
      });
      return snap.docs
        .map((d) => ({ id: d.id, ...d.data() } as PayrollRecord))
        .filter((r) => !(r as any).deleted);
    } catch (err) {
      const isQuota = isQuotaExceededError(err);
      if (isQuota) markFirestoreQuotaExceeded();
      FirestoreReadTelemetry.record({
        operation: "payroll.getPayrollRecords",
        collection: "payroll_records",
        outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
        firestoreQueries: queries,
        docsRead: 0,
        durationMs: Date.now() - started,
      });
      console.warn("[PayrollRepository] Failed to fetch payroll records:", err);
      return [];
    }
  },

  /**
   * Persists calculated payroll records to Firestore (/payroll_records).
   */
  async savePayrollRecords(businessId: string, records: PayrollRecord[]): Promise<void> {
    if (!businessId || !records || records.length === 0) return;

    console.debug(`[PAYROLL_BULLETINS_SAVE_STARTED] Saving ${records.length} records to Firestore for business ${businessId}...`);

    const event: RuntimeEvent = {
      eventId: `evt_pay_recalc_saved_${Date.now()}`,
      correlationId: `corr_recalc_${records[0]?.cycleId || "batch"}`,
      businessId,
      module: "PAYROLL",
      aggregate: "PayrollRecord",
      type: "PAYROLL_RECALCULATED",
      eventType: "PAYROLL_RECALCULATED",
      source: "PayrollRepository",
      payload: {
        recordsCount: records.length,
        cycleId: records[0]?.cycleId || "",
        business_id: businessId,
      },
      version: "1.0.0",
      status: "PENDING",
      timestamp: new Date().toISOString(),
    };

    try {
      await MessageQueue.persistAndPublishWithBatch(
        businessId,
        (batch) => {
          records.forEach((rec) => {
            const recRef = doc(db, "payroll_records", rec.id);
            const cycleIdVal = rec.cycleId || (rec as any).payroll_cycle_id || "";
            batch.set(
              recRef,
              {
                ...rec,
                cycleId: cycleIdVal,
                payroll_cycle_id: cycleIdVal,
                business_id: businessId,
                updated_at: serverTimestamp(),
                created_at: (rec as any).created_at || serverTimestamp(),
              },
              { merge: true }
            );
          });
        },
        event
      );
      console.debug(`[PAYROLL_BULLETINS_SAVE_SUCCEEDED] Persisted ${records.length} payroll_records in Firestore for business ${businessId}`);
    } catch (error: any) {
      console.error("[PAYROLL_RECALCULATION_FAILED] Failed to persist payroll_records to Firestore:", error);
      handleFirestoreError(error, OperationType.WRITE, `payroll_records/batch`);
    }
  },

  /**
   * Soft-deletes a single payroll record.
   */
  async deletePayrollRecord(recordId: string, businessId: string): Promise<void> {
    if (!businessId || !recordId) return;
    try {
      const ref = doc(db, "payroll_records", recordId);
      await updateDoc(ref, {
        deleted: true,
        deleted_at: serverTimestamp(),
        updated_at: serverTimestamp()
      });
    } catch (error) {
      console.warn(`[PayrollRepository] deletePayrollRecord fallback for ${recordId}:`, error);
      try {
        const ref = doc(db, "payroll_records", recordId);
        await deleteDoc(ref);
      } catch (delErr) {
        handleFirestoreError(delErr, OperationType.DELETE, `payroll_records/${recordId}`);
      }
    }
  },

  /**
   * Deletes a DRAFT payroll cycle (soft delete with deleted: true, child payroll_records soft delete, and forensic audit log).
   */
  async deleteCycle(cycleId: string, businessId: string, actorId: string = "system"): Promise<void> {
    if (!businessId) {
      throw new Error("Multi-Tenancy Violation: business_id is strictly required to delete PayrollCycle.");
    }

    console.debug(`[Payroll] Delete draft requested for cycle: ${cycleId}`);
    console.debug(`[Payroll] Deleting cycle from Firestore...`);

    const markLocalDeleted = () => {
      try {
        if (typeof window !== "undefined" && window.localStorage) {
          const key = `deleted_cycles_${businessId}`;
          const existing: string[] = JSON.parse(localStorage.getItem(key) || "[]");
          if (!existing.includes(cycleId)) {
            existing.push(cycleId);
            localStorage.setItem(key, JSON.stringify(existing));
          }
        }
      } catch (e) {
        console.warn("[PayrollRepository] Local deletion marker failed:", e);
      }
    };

    const ref = doc(db, "payroll_cycles", cycleId);
    let cycleData: Partial<PayrollCycle> = { id: cycleId, business_id: businessId };

    const delCheckStart = Date.now();
    try {
      const snap = await getDoc(ref);
      FirestoreReadTelemetry.record({
        operation: "payroll.deleteCycle.immutabilityCheck",
        collection: "payroll_cycles",
        outcome: "FIRESTORE_READ",
        firestoreQueries: 1,
        docsRead: snap.exists() ? 1 : 0,
        durationMs: Date.now() - delCheckStart,
        isPayrollLock: true,
      });
      if (snap.exists()) {
        cycleData = snap.data() as PayrollCycle;
        if (["SEALED", "LOCKED", "VALIDATED", "PAID"].includes(cycleData.status || "")) {
          throw new Error(`[CycleImmutabilityViolation] Impossible de supprimer un cycle protégé ou scellé (status: ${cycleData.status}).`);
        }
      }
    } catch (readErr: any) {
      if (readErr.message?.includes("CycleImmutabilityViolation")) throw readErr;
      const isQuota = isQuotaExceededError(readErr);
      if (isQuota) {
        markFirestoreQuotaExceeded();
      }
      FirestoreReadTelemetry.record({
        operation: "payroll.deleteCycle.immutabilityCheck",
        collection: "payroll_cycles",
        outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
        firestoreQueries: 1,
        docsRead: 0,
        durationMs: Date.now() - delCheckStart,
        isPayrollLock: true,
      });
      // Fail-closed: never delete a cycle if immutability cannot be verified
      throw new Error(
        `Vérification du verrouillage de paie impossible (fail-closed): ${readErr?.message || (isQuota ? "Quota limit exceeded" : "Firestore indisponible")}`
      );
    }

    // Query associated child payroll_records to soft-delete them as well
    const childRecordRefs: Array<ReturnType<typeof doc>> = [];
    try {
      let recSnap = await getDocs(query(
        collection(db, "payroll_records"),
        where("business_id", "==", businessId),
        where("cycleId", "==", cycleId)
      ));

      if (recSnap.empty) {
        recSnap = await getDocs(query(
          collection(db, "payroll_records"),
          where("business_id", "==", businessId),
          where("payroll_cycle_id", "==", cycleId)
        ));
      }

      recSnap.docs.forEach((d) => {
        childRecordRefs.push(doc(db, "payroll_records", d.id));
      });
    } catch (errRecs) {
      console.warn("[PayrollRepository] Fetching child payroll_records before delete failed:", errRecs);
    }

    const event: RuntimeEvent = {
      eventId: `evt_pay_cycle_deleted_${cycleId}_${Date.now()}`,
      correlationId: `corr_del_${cycleId}`,
      businessId,
      module: "PAYROLL",
      aggregate: "PayrollCycle",
      type: "PAYROLL_CYCLE_DELETED",
      eventType: "PAYROLL_CYCLE_DELETED",
      source: "PayrollRepository",
      payload: {
        cycleId,
        cycleName: cycleData.cycleName || cycleData.label,
        business_id: businessId,
        deletedBy: actorId,
      },
      version: "1.0.0",
      status: "PENDING",
      timestamp: new Date().toISOString()
    };

    const forensicLog: ForensicLog = {
      id: "f_del_cyc_" + Math.random().toString(36).substring(2, 9),
      timestamp: new Date().toISOString(),
      userId: actorId,
      userName: actorId || "Administrator",
      userRole: "ADMIN",
      action: "PAYROLL_CYCLE_DELETED",
      beforeState: JSON.stringify(cycleData),
      afterState: JSON.stringify({ deleted: true }),
      signature: "seal_del_" + Math.random().toString(36).substring(2, 9),
      business_id: businessId,
    };

    try {
      await MessageQueue.persistAndPublishWithBatch(
        businessId,
        (batch) => {
          // Soft-delete main cycle
          batch.set(ref, {
            deleted: true,
            deletedAt: new Date().toISOString(),
            deletedBy: actorId,
            updated_at: serverTimestamp()
          }, { merge: true });

          // Soft-delete associated child payroll_records
          childRecordRefs.forEach((recRef) => {
            batch.set(recRef, {
              deleted: true,
              deletedAt: new Date().toISOString(),
              deletedBy: actorId,
              updated_at: serverTimestamp()
            }, { merge: true });
          });
        },
        event
      );
      await ForensicLogRepository.writeForensicLog({
        ...forensicLog,
        business_id: businessId
      });
      PayrollLockService.invalidateBusiness(businessId);
      markLocalDeleted();
      console.debug(`[Payroll] Cycle deleted successfully. {softDelete: true, childRecordsMarked: ${childRecordRefs.length}}`);
    } catch (error: any) {
      const errStr = String(error?.message || error || "");
      const isQuotaOrOffline =
        errStr.includes("Quota limit exceeded") ||
        errStr.includes("RESOURCE_EXHAUSTED") ||
        errStr.includes("quota") ||
        errStr.includes("unavailable") ||
        errStr.includes("offline");

      if (isQuotaOrOffline) {
        console.warn("[PayrollRepository] Quota limit exceeded or offline while deleting cycle. Applied local fallback deletion.", error);
        markLocalDeleted();
        return;
      }

      handleFirestoreError(error, OperationType.WRITE, `payroll_cycles/${cycleId}/delete`);
      throw error;
    }
  },

  /**
   * Processes a payroll cycle calculation, generating payroll records and updating cycle state.
   */
  async processCycle(
    cycle: PayrollCycle,
    employees: Employee[],
    businessId: string
  ): Promise<PayrollRecord[]> {
    return await PayrollService.processPayrollCycle(cycle, employees, businessId);
  },

  /**
   * Validates that every active employee in a cycle has a valid contract & base salary.
   * Throws explicit error if any active employee is missing contract data.
   */
  validateEmployeeContractsForPayroll(
    employees: Employee[],
    contractsMap?: Record<string, any>
  ): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    const activeEmployees = employees.filter(e => e.status !== "TERMINATED" && e.status !== "ARCHIVED");

    activeEmployees.forEach(emp => {
      const contract = contractsMap ? contractsMap[emp.id] : (emp as any).contract;
      const baseSalary =
        contract?.baseSalary ??
        (typeof contract?.baseSalaryCents === "number" ? contract.baseSalaryCents / 100 : undefined) ??
        emp.baseSalary ??
        emp.salaryBaseHtg ??
        (typeof (emp as any).base_salary_cents === "number" ? (emp as any).base_salary_cents / 100 : 0);

      if (!Number.isFinite(baseSalary) || baseSalary <= 0) {
        errors.push(`Validation Paie Impossible: L'employé ${emp.name} (${emp.id}) n'a pas de salaire de base ou contrat valide configuré.`);
      }
    });

    if (errors.length > 0) {
      throw new Error(errors.join("\n"));
    }

    return { valid: true, errors: [] };
  },

  /**
   * Seals a payroll cycle atomically along with payslips, ledger entries, forensic log, and outbox event.
   */
  async sealCycleAtomic(params: SealPayrollParams): Promise<void> {
    const { cycle, payslips, ledgerTransactions, forensicLog } = params;
    const businessId = cycle.business_id;

    if (!businessId) {
      throw new Error("Multi-Tenancy Violation: business_id is required for sealing payroll cycle.");
    }

    // PAY-INT-001: Segregation of Duties Check
    const actorRole = params.actorRole || params.userRole || params.currentUser?.role;
    if (actorRole && !hasPermission(actorRole, "canValidatePayroll")) {
      throw new Error(`[SegregationOfDutiesViolation] User with role '${actorRole}' is not authorized to validate or seal payroll cycles. Required permission: canValidatePayroll.`);
    }

    // PAY-INT-002: Cycle Status Immutability Check
    if (cycle.status === "SEALED" || cycle.status === "PAID") {
      throw new Error(`[CycleImmutabilityViolation] Payroll cycle ${cycle.id} is already in '${cycle.status}' status and cannot be sealed again.`);
    }

    const event: RuntimeEvent = {
      eventId: `evt_pay_sealed_${cycle.id}_${Date.now()}`,
      correlationId: `corr_seal_${cycle.id}`,
      businessId,
      module: "PAYROLL",
      aggregate: "PayrollCycle",
      type: "PAYROLL_CYCLE_SEALED",
      eventType: "PAYROLL_CYCLE_SEALED",
      source: "PayrollRepository",
      payload: {
        cycleId: cycle.id,
        employeeCount: payslips.length,
        totalGross: payslips.reduce((acc, p) => acc + ((p as any).grossSalary ?? (p.amount_cents ? p.amount_cents / 100 : 0)), 0),
        totalNet: payslips.reduce((acc, p) => acc + ((p as any).netPaid ?? (p.amount_cents ? p.amount_cents / 100 : 0)), 0),
        effectiveAccountingDate: cycle.effectiveAccountingDate || cycle.endDate,
        business_id: businessId
      },
      version: "1.0.0",
      status: "PENDING",
      timestamp: new Date().toISOString()
    };

    if (params.firestoreAdmin) {
      throw new Error(
        "DIRECT_BATCH_SEAL_DISABLED: PayrollRepository.sealCycleAtomic(firestoreAdmin) is disabled. Use PayrollSealingAdminService.sealPayrollCycle()."
      );
    }

    // P0-2.12: Browser client contexts delegate exclusively to backend atomic sealing endpoint
    await this.sealCycleBackend({
      cycleId: cycle.id,
      businessId,
      branchId: (cycle as any).branchId || (cycle as any).branch_id,
      records: payslips as any[]
    });
  },

  /**
   * Rollback a sealed payroll cycle, writing reversal transactions and marking cycle as VOID or LOCKED.
   */
  async rollbackCycleAtomic(params: RollbackPayrollParams): Promise<void> {
    const { cycle, reversalTransactions, forensicLog, rollbackReason, userId } = params;
    const businessId = cycle.business_id;

    if (!businessId) {
      throw new Error("Multi-Tenancy Violation: business_id is required for rolling back payroll cycle.");
    }

    const event: RuntimeEvent = {
      eventId: `evt_pay_rollback_${cycle.id}_${Date.now()}`,
      correlationId: `corr_rollback_${cycle.id}`,
      businessId,
      module: "PAYROLL",
      aggregate: "PayrollCycle",
      type: "PAYROLL_CYCLE_ROLLED_BACK",
      eventType: "PAYROLL_CYCLE_ROLLED_BACK",
      source: "PayrollRepository",
      payload: {
        cycleId: cycle.id,
        reversalCount: reversalTransactions.length,
        reason: rollbackReason,
        business_id: businessId
      },
      version: "1.0.0",
      status: "PENDING",
      timestamp: new Date().toISOString()
    };

    try {
      await MessageQueue.persistAndPublishWithBatch(
        businessId,
        (batch) => {
          // 1. Revert cycle state to LOCKED or DRAFT, archiving sealed state
          const cycleRef = doc(db, "payroll_cycles", cycle.id);
          batch.set(cycleRef, {
            ...cycle,
            status: "LOCKED",
            rolledBackAt: new Date().toISOString(),
            rolledBackBy: userId,
            rollbackReason,
            updated_at: serverTimestamp()
          }, { merge: true });

          // Archive cycle in payroll_cycle_archives
          const archiveRef = doc(db, "payroll_cycle_archives", `archive_${cycle.id}_${Date.now()}`);
          batch.set(archiveRef, {
            ...cycle,
            archivedAt: new Date().toISOString(),
            archiveReason: "ROLLBACK",
            business_id: businessId
          });
        },
        event
      );
      if (reversalTransactions.length > 0) {
        await LedgerRepository.batchSave(
          reversalTransactions.map((tx) => ({
            ...tx,
            business_id: businessId,
            businessId,
            date: cycle.effectiveAccountingDate || cycle.endDate || tx.date
          }))
        );
      }
      await ForensicLogRepository.writeForensicLog({
        ...forensicLog,
        business_id: businessId
      });
      PayrollLockService.invalidateBusiness(businessId);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `payroll_cycles/${cycle.id}/rollback`);
      throw error;
    }
  },

  /**
   * P0-2.12 / P1-B2: Backend-owned atomic sealing of a payroll cycle via safeFetchJson (no Client SDK writes).
   */
  async sealCycleBackend(params: {
    cycleId: string;
    businessId: string;
    branchId?: string;
    records?: PayrollRecord[];
    idempotencyKey?: string;
  }): Promise<{
    replayed: boolean;
    cycle: PayrollCycle;
    payslipsCount: number;
    ledgerTransactions: LedgerTransaction[];
    sealSignature: string;
  }> {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error("Authentification requise pour sceller un cycle de paie.");
    }

    // LOT R4-A2 (P0-2): Create or idempotently verify the server-authoritative immutable snapshot
    // via POST /api/payroll/cycles/:cycleId/snapshot BEFORE attempting sealing.
    // Fail-closed: if the snapshot API rejects, sealing MUST NOT proceed.
    const snapshotResult = await PayrollInputSnapshotRepository.createAuthoritativeSnapshotViaApi(
      params.businessId,
      params.cycleId
    );
    const snapshot = snapshotResult?.snapshot;
    if (!snapshot?.id || !snapshot?.integrityHash) {
      throw new Error("MISSING_AUTHORITATIVE_SNAPSHOT: Le serveur n'a pas retourné d'empreinte autoritaire valide.");
    }

    const idempotencyKey =
      params.idempotencyKey || `payroll_seal_${params.cycleId}_${currentUser.uid}`;

    const data = await safeFetchJson<any>(
      `/api/payroll/cycles/${encodeURIComponent(params.cycleId)}/seal`,
      {
        method: "POST",
        credentials: "include",
        headers: {
          "x-idempotency-key": idempotencyKey
        },
        body: JSON.stringify({
          businessId: params.businessId,
          ...(params.branchId ? { branchId: params.branchId } : {}),
          expectedAuthoritativeSnapshotId: snapshot.id,
          expectedAuthoritativeSnapshotHash: snapshot.integrityHash
        })
      }
    );

    PayrollLockService.invalidateBusiness(params.businessId);
    return {
      replayed: Boolean(data.replayed),
      cycle: data.cycle,
      payslipsCount: Number(data.payslipsCount ?? 0),
      ledgerTransactions: data.ledgerTransactions || [],
      sealSignature: String(data.sealSignature || "")
    };
  },

  /**
   * P0-2.11 / P1-B2: Backend-owned atomic reversal of a SEALED payroll cycle via safeFetchJson.
   */
  async reverseCycleBackend(params: {
    cycleId: string;
    businessId: string;
    branchId?: string;
    reason?: string;
    records?: PayrollRecord[];
    ledgerTransactions?: LedgerTransaction[];
    idempotencyKey?: string;
  }): Promise<{
    replayed: boolean;
    reversalCycle: PayrollCycle;
    reversalRecords: PayrollRecord[];
    reversalTransactions: LedgerTransaction[];
    recoveryProposals: any[];
  }> {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error("Authentification requise pour effectuer une contre-passation de paie.");
    }
    const idempotencyKey =
      params.idempotencyKey || `payroll_rev_${params.cycleId}_${currentUser.uid}`;

    const data = await safeFetchJson<any>(
      `/api/payroll/cycles/${encodeURIComponent(params.cycleId)}/reverse`,
      {
        method: "POST",
        credentials: "include",
        headers: {
          "x-idempotency-key": idempotencyKey
        },
        body: JSON.stringify({
          businessId: params.businessId,
          ...(params.branchId ? { branchId: params.branchId } : {}),
          reason: params.reason
        })
      }
    );

    PayrollLockService.invalidateBusiness(params.businessId);
    return {
      replayed: Boolean(data.replayed),
      reversalCycle: data.reversalCycle,
      reversalRecords: data.reversalRecords || [],
      reversalTransactions: data.reversalTransactions || [],
      recoveryProposals: data.recoveryProposals || []
    };
  },

  /**
   * Fetches payslips for a given cycle.
   */
  async getPayslipsByCycle(businessId: string, cycleId: string): Promise<Payslip[]> {
    if (!businessId || !cycleId) return [];
    const started = Date.now();
    try {
      const q = query(
        collection(db, "payslips"),
        where("business_id", "==", businessId),
        where("payroll_cycle_id", "==", cycleId),
        ...guardedLimit(500)
      );
      const snap = await getDocs(q);
      FirestoreReadTelemetry.record({
        operation: "payroll.getPayslipsByCycle",
        collection: "payslips",
        outcome: "FIRESTORE_READ",
        firestoreQueries: 1,
        docsRead: snap.docs.length,
        durationMs: Date.now() - started,
      });
      return snap.docs.map(d => ({ id: d.id, ...d.data() } as Payslip));
    } catch (error) {
      const isQuota = isQuotaExceededError(error);
      if (isQuota) markFirestoreQuotaExceeded();
      FirestoreReadTelemetry.record({
        operation: "payroll.getPayslipsByCycle",
        collection: "payslips",
        outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
        firestoreQueries: 1,
        docsRead: 0,
        durationMs: Date.now() - started,
      });
      handleFirestoreError(error, OperationType.LIST, "payslips");
      return [];
    }
  }
};
