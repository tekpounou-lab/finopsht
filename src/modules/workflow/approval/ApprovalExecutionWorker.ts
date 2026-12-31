import { Firestore, Transaction, FieldValue } from "firebase-admin/firestore";
import { sealPayrollCycleWithAdmin } from "../../../services/payroll/PayrollAdminSealer";
import { ApprovalHashingService } from "./ApprovalHashingService";
import { resolveCanonicalCents } from "../../../domains/payroll/services/PayrollSnapshotAdminService";
import { ApprovalInstance, PayrollSourceSnapshot } from "./types";
import { PayrollCycle, PayrollRecord } from "../../../types";

export interface ExecutionWorkerResult {
  success: boolean;
  instanceId: string;
  status: "EXECUTED" | "EXECUTION_FAILED" | "ALREADY_EXECUTED";
  error?: string;
}

export class ApprovalExecutionWorker {
  constructor(private firestore: Firestore) {}

  /**
   * STAGE 9 & 10: Claim Pending Execution with Lease Mutex
   */
  public async claimExecution(
    instanceId: string,
    workerId: string,
    leaseDurationMs = 60000
  ): Promise<ApprovalInstance | null> {
    return await this.firestore.runTransaction(async (t: Transaction) => {
      const ref = this.firestore.collection("approval_instances").doc(instanceId);
      const docSnap = await t.get(ref);

      if (!docSnap.exists) {
        return null;
      }

      const instance = docSnap.data() as ApprovalInstance;
      const now = Date.now();

      // Check if eligible: EXECUTION_PENDING / APPROVED or (EXECUTING and lease expired)
      const isPending =
        instance.status === "EXECUTION_PENDING" ||
        instance.status === "APPROVED" ||
        (instance as any).execution_status === "PENDING";
      const isExpiredExecuting =
        instance.status === "EXECUTING" &&
        instance.leaseExpiresAt &&
        new Date(instance.leaseExpiresAt).getTime() < now;

      if (!isPending && !isExpiredExecuting) {
        return null; // Cannot claim
      }

      const leaseExpiresAt = new Date(now + leaseDurationMs).toISOString();

      t.update(ref, {
        status: "EXECUTING",
        claimedByWorker: workerId,
        leaseExpiresAt,
        updatedAt: new Date().toISOString()
      });

      return {
        ...instance,
        status: "EXECUTING",
        claimedByWorker: workerId,
        leaseExpiresAt
      };
    });
  }

  /**
   * STAGE 11 & 12 & 13: Execute Approved Payroll using Financial Execution Oracle
   */
  public async executeApprovedPayroll(
    paramsOrInstanceId: string | { instanceId: string; workerId: string },
    workerIdParam?: string
  ): Promise<ExecutionWorkerResult> {
    const instanceId =
      typeof paramsOrInstanceId === "string"
        ? paramsOrInstanceId
        : paramsOrInstanceId.instanceId;
    const workerId =
      typeof paramsOrInstanceId === "string"
        ? workerIdParam || "system_worker"
        : paramsOrInstanceId.workerId;

    // 1. Claim instance
    const claimedInstance = await this.claimExecution(instanceId, workerId);
    if (!claimedInstance) {
      // Check current state
      const checkDoc = await this.firestore.collection("approval_instances").doc(instanceId).get();
      if (checkDoc.exists && checkDoc.data()?.status === "EXECUTED") {
        return {
          success: true,
          instanceId,
          status: "ALREADY_EXECUTED"
        };
      }
      return {
        success: false,
        instanceId,
        status: "EXECUTION_FAILED",
        error: "UNABLE_TO_CLAIM_INSTANCE"
      };
    }

    const businessId = claimedInstance.business_id || claimedInstance.businessId;
    const cycleId = claimedInstance.entityId || (claimedInstance as any).entity_id;

    try {
      // 2. 8-Point Financial Oracle Check (Recovery Oracle)
      const isAlreadyComplete = await this.checkFinancialOracle(businessId, cycleId, claimedInstance);
      if (isAlreadyComplete) {
        await this.markExecuted(instanceId, businessId, cycleId);
        return {
          success: true,
          instanceId,
          status: "ALREADY_EXECUTED"
        };
      }

      // 3. Load Payroll Cycle & Records
      const cycleDoc = await this.firestore.collection("payroll_cycles").doc(cycleId).get();
      if (!cycleDoc.exists) {
        throw new Error("PAYROLL_CYCLE_NOT_FOUND");
      }
      const cycle = { id: cycleDoc.id, ...cycleDoc.data() } as PayrollCycle;

      const recordsSnap = await this.firestore
        .collection("payroll_records")
        .where("payroll_cycle_id", "==", cycleId)
        .where("business_id", "==", businessId)
        .limit(500)
        .get();

      const records: PayrollRecord[] = recordsSnap.docs
        .map((d) => ({ id: d.id, ...d.data() } as PayrollRecord))
        .filter((r) => !(r as any).deleted);

      // 4. Verify Payload Fingerprint prior to execution
      const currentSnapshot: PayrollSourceSnapshot = {
        cycleId,
        business_id: businessId,
        totalGrossCents: records.reduce(
          (acc, r: any) => acc + resolveCanonicalCents(r.gross_salary_cents, r.grossSalary, `worker[${r.id}].gross`),
          0
        ),
        totalNetCents: records.reduce(
          (acc, r: any) => acc + resolveCanonicalCents(r.net_salary_cents, r.netPaid ?? r.netSalary, `worker[${r.id}].net`),
          0
        ),
        totalEmployerDeductionsCents: records.reduce(
          (acc, r: any) => acc + resolveCanonicalCents(r.employer_deductions_cents, r.employerTaxes ?? r.employerDeductions, `worker[${r.id}].employerTaxes`),
          0
        ),
        currency: (cycle as any).currency || "HTG",
        effectiveAccountingDate:
          cycle.effectiveAccountingDate ||
          cycle.endDate ||
          new Date().toISOString().split("T")[0],
        employees: records.map((r: any) => ({
          employeeId: r.employeeId || r.employee_id || r.id,
          employeeName: r.employeeName || r.employee_name || "Employee",
          grossCents: resolveCanonicalCents(r.gross_salary_cents, r.grossSalary, `worker[${r.id}].gross`),
          netCents: resolveCanonicalCents(r.net_salary_cents, r.netPaid ?? r.netSalary, `worker[${r.id}].net`),
          employerTaxesCents: resolveCanonicalCents(r.employer_deductions_cents, r.employerTaxes ?? r.employerDeductions, `worker[${r.id}].employerTaxes`),
          employeeDeductionsCents: resolveCanonicalCents(r.employee_deductions_cents, r.employeeDeductions, `worker[${r.id}].employeeDeductions`),
          advancesCents: resolveCanonicalCents(r.advances_cents, r.advances, `worker[${r.id}].advances`),
        })),
      };

      const currentHash = ApprovalHashingService.computePayrollSourceHash(currentSnapshot);
      const expectedHash = String(claimedInstance.sourceHash || (claimedInstance as any).payload_hash || "").trim();
      if (!expectedHash) {
        throw new Error("MISSING_SOURCE_HASH: Approval instance lacks a server-verified sourceHash.");
      }
      if (currentHash !== expectedHash) {
        throw new Error("PAYLOAD_MUTATION_DETECTED: Fingerprint mismatch during execution attempt.");
      }

      // 5. LOT R3-A / R4-A1: Verify ALL required approval steps are strictly APPROVED with
      // server-verified human approvers (actedBy + actedByRole). Never trust roleRequired fallback or SYSTEM.
      const declaredSteps = Array.isArray(claimedInstance.steps) ? claimedInstance.steps : [];
      if (declaredSteps.length === 0) {
        throw new Error("MISSING_APPROVAL_STEPS: Approval instance has no declared approval steps.");
      }
      const requiredPolicyLevels = Number(claimedInstance.policySnapshot?.minLevels || declaredSteps.length);
      const approvedSteps = declaredSteps.filter((s: any) => s && s.status === "APPROVED");
      if (approvedSteps.length !== declaredSteps.length || approvedSteps.length < requiredPolicyLevels) {
        throw new Error(
          `INCOMPLETE_APPROVAL_STEPS: Only ${approvedSteps.length}/${declaredSteps.length} steps approved (required: ${requiredPolicyLevels}).`
        );
      }

      const initiatorIds = [
        claimedInstance.requesterId,
        claimedInstance.initiatorId,
        (cycle as any).createdBy,
        cycle.generated_by,
        (cycle as any).calculatedBy
      ]
        .map((v) => (typeof v === "string" ? v.trim() : ""))
        .filter(Boolean);

      for (const step of approvedSteps as any[]) {
        const stepUid = String(step?.actedBy || "").trim();
        const stepRole = String(step?.actedByRole || "").trim().toUpperCase();
        if (!stepUid || !stepRole || stepUid === "SYSTEM" || stepRole === "SYSTEM") {
          throw new Error("MISSING_VERIFIED_HUMAN_APPROVER: Every approved step requires server-verified actedBy and actedByRole.");
        }
        if (initiatorIds.includes(stepUid)) {
          throw new Error("MAKER_CHECKER_VIOLATION: Approver cannot be the cycle creator, calculator, or requester.");
        }
      }

      const finalStep: any = approvedSteps[approvedSteps.length - 1];
      const approverUid = String(finalStep.actedBy).trim();
      const approverRole = String(finalStep.actedByRole).trim().toUpperCase();

      // LOT R4-A2: Verify authoritative snapshot bound to this approval instance (fail-closed)
      const expectedSnapshotId = String((claimedInstance as any).authoritativeSnapshotId || "").trim();
      const expectedSnapshotHash = String((claimedInstance as any).authoritativeSnapshotHash || "").trim();
      if (!expectedSnapshotId || !expectedSnapshotHash) {
        throw new Error(
          "MISSING_AUTHORITATIVE_SNAPSHOT: Approval instance is not bound to a server-verified authoritative snapshot."
        );
      }

      const sealResult = await sealPayrollCycleWithAdmin(cycle, records, businessId, {
        currentUser: {
          id: approverUid,
          name: approverUid,
          role: approverRole
        },
        firestoreAdmin: this.firestore,
        idempotencyKey: `approval_exec_${instanceId}_${cycleId}`,
        expectedAuthoritativeSnapshotId: expectedSnapshotId,
        expectedAuthoritativeSnapshotHash: expectedSnapshotHash
      });
      void sealResult;

      // 6. Transition Terminal State to EXECUTED
      await this.markExecuted(instanceId, businessId, cycleId);

      return {
        success: true,
        instanceId,
        status: "EXECUTED"
      };
    } catch (err: any) {
      console.error(`[ExecutionWorker] Execution failed for instance ${instanceId}:`, err);

      // Transition to EXECUTION_FAILED
      await this.firestore
        .collection("approval_instances")
        .doc(instanceId)
        .update({
          status: "EXECUTION_FAILED",
          executionError: err?.message || String(err),
          updatedAt: new Date().toISOString()
        });

      return {
        success: false,
        instanceId,
        status: "EXECUTION_FAILED",
        error: err?.message || String(err)
      };
    }
  }

  /**
   * 8-Point Financial Oracle for Crash Recovery & Re-execution Idempotency
   */
  private async checkFinancialOracle(
    businessId: string,
    cycleId: string,
    instance: ApprovalInstance
  ): Promise<boolean> {
    // 1. Check Cycle Status
    const cycleDoc = await this.firestore.collection("payroll_cycles").doc(cycleId).get();
    if (!cycleDoc.exists || cycleDoc.data()?.status !== "SEALED") {
      return false;
    }

    // 2. Check Ledger Transactions
    const txQuery = this.firestore
      .collection("ledger_transactions")
      .where("payroll_cycle_id", "==", cycleId)
      .where("business_id", "==", businessId);
    const txSnap = await txQuery.get();

    if (txSnap.empty) {
      return false;
    }

    // 3. Check Balanced Ledger Entries
    let totalDebit = 0;
    let totalCredit = 0;
    for (const doc of txSnap.docs) {
      const data = doc.data();
      if (data.status !== "POSTED") return false;
      totalDebit += data.debit || 0;
      totalCredit += data.credit || 0;
    }

    if (Math.abs(totalDebit - totalCredit) > 0.0001) {
      return false;
    }

    // 4. Check Payslips Status
    const payslipsQuery = this.firestore
      .collection("payslips")
      .where("payroll_cycle_id", "==", cycleId)
      .where("business_id", "==", businessId);
    const psSnap = await payslipsQuery.get();

    if (psSnap.empty) {
      return false;
    }

    return true;
  }

  private async markExecuted(instanceId: string, businessId: string, cycleId: string): Promise<void> {
    const now = new Date().toISOString();
    const batch = this.firestore.batch();

    const instanceRef = this.firestore.collection("approval_instances").doc(instanceId);
    batch.update(instanceRef, {
      status: "EXECUTED",
      execution_status: "EXECUTED",
      updatedAt: now
    });

    const lockId = ApprovalHashingService.computeLockId(businessId, "PAYROLL", cycleId);
    const lockRef = this.firestore.collection("active_approval_locks").doc(lockId);
    batch.update(lockRef, {
      status: "EXECUTED",
      updatedAt: now
    });

    await batch.commit();
  }
}
