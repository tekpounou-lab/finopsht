import { auth, db } from "../lib/firebase";
import { 
  doc, 
  getDoc, 
  updateDoc, 
  query, 
  collection, 
  where, 
  getDocs, 
  writeBatch,
  setDoc,
  deleteDoc
} from "firebase/firestore";
import { Employee } from "../types";
import { EventBus } from "../modules/runtime/EventBus";
import { EmployeeAuditService } from "../services/audit/EmployeeAuditService";
import { ForensicLogRepository } from "./ForensicLogRepository";
import { BranchRepository, DepartmentRepository, CostCenterRepository } from "./organization";
import { mapEmployee } from "../utils/caseConverter";
import { IntegrityValidator } from "../services/integrity/ForeignKeyIntegrityValidator";
import { validateOrThrow, EmployeeIntegritySchema, FinopsException } from "../validations/integritySchemas";
import {
  extractRawOperationalProfileFromRecord,
  normalizeRole,
  validateRoleOperationalProfileCompatibility
} from "../domains/rbac/operationalProfilePolicy";
import { stripUndefinedFields } from "../domains/organization/services/orgResolutionShared";
import {
  PermissionService,
  isTenantEmployeeDirectoryReaderRole,
} from "../services/PermissionService";
import {
  UserEmailSyncClient,
  ChangeUserEmailClientResult,
  ChangeUserIdentityRoleClientResult
} from "../services/identity/UserEmailSyncClient";

export class EmployeeRepository {
  /**
   * Verifies if the business has room under its subscription seat limit for new employees.
   * Throws FinopsException if seatsUsed + additionalCount > seatsLimit.
   */
  static async assertSeatLimitNotExceeded(businessId: string, additionalCount: number = 1): Promise<void> {
    const { SubscriptionRepository } = await import("./index");
    const sub = await SubscriptionRepository.getWorkspaceSubscription(businessId);

    const q = query(collection(db, "employees"), where("business_id", "==", businessId));
    const snap = await getDocs(q);
    const currentActive = snap.docs.filter(d => {
      const data = d.data();
      return data.status !== "TERMINATED" && data.status !== "ARCHIVED" && data.isActive !== false;
    }).length;

    let seatsLimit = sub.allowedLimits?.maxEmployees ?? sub.seats ?? 100;

    // Auto-adjust trial / free_tier onboarding limit if importing an initial or bulk dataset
    if (sub.plan === "FREE_TIER" || sub.plan === "TRIAL" || sub.status === "TRIAL" || sub.status === "PENDING") {
      if (currentActive + additionalCount > seatsLimit) {
        seatsLimit = Math.max(seatsLimit, currentActive + additionalCount + 20);
        await SubscriptionRepository.saveSubscription(businessId, {
          ...sub,
          allowedLimits: {
            ...sub.allowedLimits,
            maxEmployees: seatsLimit,
            maxTransactions: sub.allowedLimits?.maxTransactions ?? 10000,
            featuresEnabled: sub.allowedLimits?.featuresEnabled ?? ["attendance", "payroll", "hr", "accounting"]
          }
        }).catch((err: any) => {
          console.warn("[EmployeeRepository] Non-superadmin client skipped remote subscription write:", err?.message || err);
        });
      }
    }

    if (currentActive + additionalCount > seatsLimit) {
      throw new FinopsException(
        `Dépassement de la limite de collaborateurs : Votre forfait (${sub.plan}) autorise au maximum ${seatsLimit} collaborateurs. Vous en comptez actuellement ${currentActive}. Veuillez mettre à niveau votre forfait dans la console Super Admin.`,
        "SEAT_LIMIT_EXCEEDED",
        { currentActive, seatsLimit, plan: sub.plan, additionalCount },
        "Employee",
        403
      );
    }
  }

  /**
   * Suspends an employee: updates status in Firestore, logs audit & forensic entry, blocks login.
   */
  static async suspendEmployee(
    employeeId: string, 
    reason?: string, 
    actor?: { uid: string; name?: string; role?: string }
  ): Promise<Employee> {
    const empRef = doc(db, "employees", employeeId);
    const updates = {
      status: "SUSPENDED" as const,
      isActive: false,
      is_active: false,
      suspendedAt: new Date().toISOString(),
      suspensionReason: reason || "",
      updatedAt: new Date().toISOString()
    };

    await updateDoc(empRef, updates);
    const snap = await getDoc(empRef);
    const updatedEmp = snap.exists() ? mapEmployee<Employee>({ id: snap.id, ...snap.data() }) : null;

    if (updatedEmp) {
      await EmployeeAuditService.logTransition({
        employeeId,
        actorId: actor?.uid || "system",
        actorName: actor?.name || "Administrator",
        actorRole: actor?.role || "UNASSIGNED",
        business_id: updatedEmp.business_id,
        action: "EMPLOYEE_SUSPENDED",
        beforeState: { status: "ACTIVE", isActive: true },
        afterState: { status: "SUSPENDED", isActive: false, suspensionReason: reason || "" },
        severity: "warning",
        metadata: { reason: reason || "" }
      });

      try {
        const forensicLog = await ForensicLogRepository.createAndSignLog({
          business_id: updatedEmp.business_id,
          actorId: actor?.uid || "system",
          userName: actor?.name || "Administrator",
          userRole: actor?.role || "UNASSIGNED",
          action: "EMPLOYEE_SUSPENDED",
          beforeState: JSON.stringify({ status: "ACTIVE", isActive: true }),
          afterState: JSON.stringify({ status: "SUSPENDED", isActive: false, suspensionReason: reason || "" }),
          timestamp: new Date().toISOString(),
          details: `Suspension employé ${updatedEmp.name} (${employeeId})`,
          entityType: "EMPLOYEE",
          entityId: employeeId,
          severity: "warning",
          metadata: {
            employeeId,
            employeeName: updatedEmp.name,
            employeeEmail: updatedEmp.email,
            reason: reason || "",
            actionedBy: actor?.uid || "system"
          }
        });
        await ForensicLogRepository.writeForensicLog(forensicLog);
      } catch (e) {
        console.warn("[EmployeeRepository] Forensic log write skipped:", e);
      }

      EventBus.publish(EventBus.createEvent({
        correlationId: `suspend_${employeeId}_${Date.now()}`,
        actorId: actor?.uid,
        businessId: updatedEmp.business_id,
        module: "WORKFORCE",
        aggregate: "EMPLOYEE",
        type: "EmployeeSuspended",
        payload: { employeeId, employeeName: updatedEmp.name, reason }
      }));
    }

    return updatedEmp as Employee;
  }

  /**
   * Reactivates a suspended employee: restores ACTIVE status and access in Firestore.
   */
  static async reactivateEmployee(
    employeeId: string, 
    actor?: { uid: string; name?: string; role?: string }
  ): Promise<Employee> {
    const empRef = doc(db, "employees", employeeId);
    const updates = {
      status: "ACTIVE" as const,
      isActive: true,
      is_active: true,
      suspendedAt: null,
      suspensionReason: null,
      updatedAt: new Date().toISOString()
    };

    await updateDoc(empRef, updates);
    const snap = await getDoc(empRef);
    const updatedEmp = snap.exists() ? mapEmployee<Employee>({ id: snap.id, ...snap.data() }) : null;

    if (updatedEmp) {
      await EmployeeAuditService.logTransition({
        employeeId,
        actorId: actor?.uid || "system",
        actorName: actor?.name || "Administrator",
        actorRole: actor?.role || "UNASSIGNED",
        business_id: updatedEmp.business_id,
        action: "EMPLOYEE_ACTIVATED",
        beforeState: { status: "SUSPENDED", isActive: false },
        afterState: { status: "ACTIVE", isActive: true },
        severity: "info",
        metadata: {}
      });

      try {
        const forensicLog = await ForensicLogRepository.createAndSignLog({
          business_id: updatedEmp.business_id,
          actorId: actor?.uid || "system",
          userName: actor?.name || "Administrator",
          userRole: actor?.role || "UNASSIGNED",
          action: "EMPLOYEE_REACTIVATED",
          beforeState: JSON.stringify({ status: "SUSPENDED", isActive: false }),
          afterState: JSON.stringify({ status: "ACTIVE", isActive: true }),
          timestamp: new Date().toISOString(),
          details: `Réactivation employé ${updatedEmp.name} (${employeeId})`,
          entityType: "EMPLOYEE",
          entityId: employeeId,
          severity: "info",
          metadata: {
            employeeId,
            employeeName: updatedEmp.name,
            employeeEmail: updatedEmp.email,
            actionedBy: actor?.uid || "system"
          }
        });
        await ForensicLogRepository.writeForensicLog(forensicLog);
      } catch (e) {
        console.warn("[EmployeeRepository] Forensic log write skipped:", e);
      }

      EventBus.publish(EventBus.createEvent({
        correlationId: `reactivate_${employeeId}_${Date.now()}`,
        actorId: actor?.uid,
        businessId: updatedEmp.business_id,
        module: "WORKFORCE",
        aggregate: "EMPLOYEE",
        type: "EmployeeReactivated",
        payload: { employeeId, employeeName: updatedEmp.name }
      }));
    }

    return updatedEmp as Employee;
  }

  /**
   * Safe self-service profile update for an employee.
   * Strictly blocks changes to sensitive/admin fields (e.g. salary, role, status).
   */
  static async updateSelfServiceProfile(
    employeeId: string,
    allowedUpdates: {
      phone?: string;
      address?: string;
      emergencyContactName?: string;
      emergencyContactPhone?: string;
      emergencyContactRelation?: string;
    },
    actor: { uid: string; name?: string; role?: string }
  ): Promise<Employee> {
    const sanitized: Partial<Employee> = {};
    if (allowedUpdates.phone !== undefined) sanitized.phone = allowedUpdates.phone;
    if (allowedUpdates.address !== undefined) (sanitized as any).address = allowedUpdates.address;
    if (allowedUpdates.emergencyContactName !== undefined) (sanitized as any).emergencyContactName = allowedUpdates.emergencyContactName;
    if (allowedUpdates.emergencyContactPhone !== undefined) (sanitized as any).emergencyContactPhone = allowedUpdates.emergencyContactPhone;
    if (allowedUpdates.emergencyContactRelation !== undefined) (sanitized as any).emergencyContactRelation = allowedUpdates.emergencyContactRelation;

    const emp = await this.updateEmployee(employeeId, sanitized, actor);

    try {
      const forensicLog = await ForensicLogRepository.createAndSignLog({
        business_id: emp.business_id,
        actorId: actor.uid,
        userName: actor.name || emp.name,
        userRole: actor.role || "EMPLOYEE",
        action: "EMPLOYEE_PROFILE_UPDATED",
        beforeState: JSON.stringify({ phone: emp.phone, address: (emp as any).address }),
        afterState: JSON.stringify(sanitized),
        timestamp: new Date().toISOString(),
        details: `Mise à jour profil employé ${emp.name} (${employeeId})`,
        entityType: "EMPLOYEE",
        entityId: employeeId,
        severity: "info",
        metadata: {
          employeeId,
          employeeName: emp.name,
          employeeEmail: emp.email,
          updatedFields: Object.keys(sanitized)
        }
      });
      await ForensicLogRepository.writeForensicLog(forensicLog);
    } catch (e) {
      console.warn("[EmployeeRepository] Forensic log write skipped for profile update:", e);
    }

    return emp;
  }
  /**
   * Updates an employee record. Any email change is executed server-side via
   * POST /api/users/change-email (Firebase Auth + Firestore users/employees/memberships + invitations).
   */
  static async updateEmployee(employeeId: string, updates: Partial<Employee>, actor?: any): Promise<Employee> {
    const { employee } = await this.updateEmployeeWithEmailSync(employeeId, updates, actor);
    return employee;
  }

  /**
   * Updates an employee record and returns explicit server-side identity, role, email,
   * and versioned invitation synchronization details.
   */
  static async updateEmployeeWithEmailSync(
    employeeId: string,
    updates: Partial<Employee>,
    actor?: any
  ): Promise<{
    employee: Employee;
    emailSyncResult: ChangeUserEmailClientResult | null;
    identitySyncResult: ChangeUserIdentityRoleClientResult | null;
  }> {
    const batch = writeBatch(db);
    const empRef = doc(db, "employees", employeeId);

    // Fetch existing employee data to detect identity/role/profile/org changes
    const existingSnap = await getDoc(empRef);
    const existingData = existingSnap.exists() ? (existingSnap.data() as Employee) : null;

    const oldCleanEmail = (existingData?.email || (existingData as any)?.normalizedEmail || "")
      .toLowerCase()
      .trim();
    const incomingCleanEmail =
      typeof updates.email === "string" ? updates.email.toLowerCase().trim() : "";
    const isEmailChanging = Boolean(incomingCleanEmail && incomingCleanEmail !== oldCleanEmail);

    const existingRole = normalizeRole(existingData?.role) || "";
    const incomingRole = updates.role !== undefined ? normalizeRole(updates.role) || "" : "";
    const isRoleChanging = Boolean(incomingRole && incomingRole !== existingRole);

    const hasExplicitProfileKey =
      "operational_profile" in updates || "operationalProfile" in (updates as any);
    const updateProfileInfo = extractRawOperationalProfileFromRecord(updates);
    if (hasExplicitProfileKey && updateProfileInfo.conflict) {
      throw new Error(
        "CONFLICTING_OPERATIONAL_PROFILE_FIELDS: Incohérence entre operational_profile et operationalProfile."
      );
    }
    const existingProfileInfo = extractRawOperationalProfileFromRecord(existingData);
    const oldProfileStr = String(existingProfileInfo.rawValue || "").trim().toLowerCase();
    const newProfileStr = hasExplicitProfileKey
      ? String(updateProfileInfo.rawValue || "").trim().toLowerCase()
      : oldProfileStr;
    const isProfileChanging = hasExplicitProfileKey && newProfileStr !== oldProfileStr;

    const existingBranch = String(existingData?.branchId || existingData?.branch_id || "").trim();
    const incomingBranch =
      updates.branchId !== undefined
        ? String(updates.branchId || "").trim()
        : (updates as any).branch_id !== undefined
          ? String((updates as any).branch_id || "").trim()
          : "";
    const isBranchChanging = Boolean(incomingBranch && incomingBranch !== existingBranch);

    const existingDept = String(
      existingData?.departmentId || existingData?.department_id || ""
    ).trim();
    const incomingDept =
      updates.departmentId !== undefined
        ? String(updates.departmentId || "").trim()
        : (updates as any).department_id !== undefined
          ? String((updates as any).department_id || "").trim()
          : "";
    const isDepartmentChanging = Boolean(incomingDept && incomingDept !== existingDept);

    const isRoleOrStructureChanging =
      isRoleChanging || isProfileChanging || isBranchChanging || isDepartmentChanging;

    // 1. Server-authoritative identity/role/email/invitation sync BEFORE non-identity HR fields
    let emailSyncResult: ChangeUserEmailClientResult | null = null;
    let identitySyncResult: ChangeUserIdentityRoleClientResult | null = null;

    const targetUid =
      String(existingData?.firebase_uid || (existingData as any)?.uid || "").trim() || undefined;
    const businessId =
      String(existingData?.business_id || (existingData as any)?.businessId || "").trim() ||
      undefined;

    if (isRoleOrStructureChanging) {
      identitySyncResult = await UserEmailSyncClient.changeUserIdentityAndRole({
        targetUid,
        employeeId,
        businessId,
        newEmail: isEmailChanging ? incomingCleanEmail : undefined,
        newRole: isRoleChanging ? incomingRole : undefined,
        hasOperationalProfileInput: hasExplicitProfileKey,
        newOperationalProfile: hasExplicitProfileKey
          ? (updateProfileInfo.rawValue as string | null) ?? null
          : undefined,
        newBranchId: isBranchChanging ? incomingBranch : undefined,
        newDepartmentId: isDepartmentChanging ? incomingDept : undefined,
        displayName: typeof updates.name === "string" ? updates.name : undefined,
        position: typeof updates.position === "string" ? updates.position : undefined
      });
    } else if (isEmailChanging) {
      emailSyncResult = await UserEmailSyncClient.changeUserEmail({
        targetUid,
        employeeId,
        businessId,
        newEmail: incomingCleanEmail
      });
    }

    const sanitizedClientUpdates: Record<string, any> = { ...updates };
    if (isEmailChanging || isRoleOrStructureChanging) {
      // Identity fields persisted atomically on the server — never overwrite with stale client copies
      delete sanitizedClientUpdates.email;
      delete sanitizedClientUpdates.normalizedEmail;
      delete sanitizedClientUpdates.email_history;
    }
    if (isRoleOrStructureChanging) {
      delete sanitizedClientUpdates.role;
      delete sanitizedClientUpdates.operational_profile;
      delete sanitizedClientUpdates.operationalProfile;
      delete sanitizedClientUpdates.permissions;
      delete sanitizedClientUpdates.identityVersion;
      delete sanitizedClientUpdates.identitySyncState;
      delete sanitizedClientUpdates.identitySyncError;
      delete sanitizedClientUpdates.lastIdentitySyncAt;
      delete sanitizedClientUpdates.lastOperationId;
      if (isBranchChanging) {
        delete sanitizedClientUpdates.branchId;
        delete sanitizedClientUpdates.branch_id;
      }
      if (isDepartmentChanging) {
        delete sanitizedClientUpdates.departmentId;
        delete sanitizedClientUpdates.department_id;
      }
    }

    const finalUpdates: any = {
      ...sanitizedClientUpdates,
      updatedAt: new Date().toISOString()
    };

    const touchesRoleOrProfile =
      !isRoleOrStructureChanging &&
      (updates.role !== undefined ||
        "operational_profile" in updates ||
        "operationalProfile" in (updates as any));

    if (touchesRoleOrProfile) {
      const effectiveRole = normalizeRole(updates.role ?? existingData?.role);
      const rawTargetProfile = hasExplicitProfileKey
        ? updateProfileInfo.rawValue
        : existingProfileInfo.rawValue;

      const compat = validateRoleOperationalProfileCompatibility(effectiveRole, rawTargetProfile, {
        allowLegacyBarberAlias: true,
        allowMissingForExecutiveOrOversight: true
      });
      if (!compat.valid) {
        throw new Error(`${compat.code}: ${compat.reason}`);
      }
      if (effectiveRole) {
        finalUpdates.role = effectiveRole;
      }
      if (compat.normalizedProfile !== null) {
        finalUpdates.operational_profile = compat.normalizedProfile;
        finalUpdates.operationalProfile = compat.normalizedProfile;
      } else {
        finalUpdates.operational_profile = null;
        finalUpdates.operationalProfile = null;
      }
    }

    if (!isBranchChanging) {
      if (updates.branchId !== undefined) {
        finalUpdates.branch_id = updates.branchId;
      } else if ((updates as any).branch_id !== undefined) {
        finalUpdates.branchId = (updates as any).branch_id;
      }
    }

    if (!isDepartmentChanging) {
      if (updates.departmentId !== undefined) {
        finalUpdates.department_id = updates.departmentId;
      } else if ((updates as any).department_id !== undefined) {
        finalUpdates.departmentId = (updates as any).department_id;
      }
    }

    const resolvedSalary = updates.baseSalary !== undefined 
      ? updates.baseSalary 
      : (updates.salaryBaseHtg !== undefined ? updates.salaryBaseHtg : (updates as any).salary_base_htg);
    if (resolvedSalary !== undefined) {
      finalUpdates.baseSalary = resolvedSalary;
      finalUpdates.salaryBaseHtg = resolvedSalary;
    }

    const resolvedCommission = updates.commissionRate !== undefined 
      ? updates.commissionRate 
      : (updates as any).commission_rate;
    if (resolvedCommission !== undefined) {
      finalUpdates.commissionRate = resolvedCommission;
      finalUpdates.commission_rate = resolvedCommission;
    }

    // Remove undefined keys to avoid Firestore client SDK rejection
    const cleanFinalUpdates = stripUndefinedFields(finalUpdates);
    const hasNonTimestampEmployeeUpdates = Object.keys(cleanFinalUpdates).some(
      (k) => k !== "updatedAt"
    );

    if (hasNonTimestampEmployeeUpdates) {
      batch.update(empRef, cleanFinalUpdates);
    }

    // Sync active Employee Contract if compensation, contractType, or regime changed
    const hasContractRelevantChange =
      resolvedSalary !== undefined ||
      Boolean(updates.contractType) ||
      Boolean(updates.payRegime || updates.paymentModel) ||
      resolvedCommission !== undefined;

    let hasContractBatchOps = false;
    if (hasContractRelevantChange) {
      const contractQ1 = query(
        collection(db, "employee_contracts"),
        where("employeeId", "==", employeeId)
      );
      const contractQ2 = query(
        collection(db, "employee_contracts"),
        where("employee_id", "==", employeeId)
      );

      const [contractSnap1, contractSnap2] = await Promise.all([
        getDocs(contractQ1).catch(() => null),
        getDocs(contractQ2).catch(() => null)
      ]);

      const contractDocs = [...(contractSnap1?.docs || []), ...(contractSnap2?.docs || [])];
      const processedContractIds = new Set<string>();

      contractDocs.forEach((cDoc) => {
        if (!processedContractIds.has(cDoc.id)) {
          processedContractIds.add(cDoc.id);
          const cUpdates: any = {
            updatedAt: new Date().toISOString()
          };
          if (resolvedSalary !== undefined) {
            cUpdates.salaryBaseHtg = resolvedSalary;
          }
          if (updates.contractType) {
            cUpdates.contractType = updates.contractType;
          }
          if (updates.payRegime || updates.paymentModel) {
            cUpdates.payRegime = (updates.payRegime || updates.paymentModel?.toLowerCase()) as any;
          }
          if (resolvedCommission !== undefined) {
            cUpdates.commissionRate = resolvedCommission;
          }
          batch.update(cDoc.ref, cUpdates);
          hasContractBatchOps = true;
        }
      });
    }

    if (hasNonTimestampEmployeeUpdates || hasContractBatchOps) {
      await batch.commit();
    }

    const updatedSnap = await getDoc(empRef);
    const updatedEmp = updatedSnap.exists() 
      ? mapEmployee<Employee>({ id: updatedSnap.id, ...updatedSnap.data() }) 
      : mapEmployee<Employee>({
          ...(existingData || {}),
          ...updates,
          ...(isEmailChanging ? { email: incomingCleanEmail, normalizedEmail: incomingCleanEmail } : {}),
          id: employeeId
        });

    if (actor) {
      const auditAction = isEmailChanging
        ? "EMAIL_CHANGED"
        : updates.role !== undefined
          ? "ROLE_CHANGED"
          : updates.branchId !== undefined
            ? "BRANCH_ASSIGNED"
            : "DEPARTMENT_ASSIGNED";
      await EmployeeAuditService.logTransition({
        employeeId,
        actorId: actor.uid || actor.id || "system",
        actorName: actor.name || "System",
        actorRole: actor.role || "ADMIN",
        business_id: updatedEmp.business_id || existingData?.business_id || "",
        action: auditAction,
        beforeState: existingData,
        afterState: updatedEmp,
        severity: "info"
      }).catch(() => {});
    }

    EventBus.publish(EventBus.createEvent({
      correlationId: `update_${employeeId}`,
      actorId: actor?.uid,
      businessId: updatedEmp.business_id,
      module: "WORKFORCE",
      aggregate: "EMPLOYEE",
      type: "EmployeeUpdated",
      payload: { employeeId, updates }
    }));

    return { employee: updatedEmp, emailSyncResult, identitySyncResult };
  }

  static canListAll(actorRole?: string | null): boolean {
    const resolvedRole = actorRole !== undefined ? actorRole : PermissionService.getRole();
    return isTenantEmployeeDirectoryReaderRole(resolvedRole);
  }

  static async listAll(businessId?: string, actorRole?: string | null): Promise<Employee[]> {
    const cleanBusinessId = typeof businessId === "string" ? businessId.trim() : "";
    if (!cleanBusinessId) {
      throw new Error("MISSING_BUSINESS_ID: businessId is required for EmployeeRepository.listAll");
    }

    const resolvedRole = actorRole !== undefined ? actorRole : PermissionService.getRole();
    if (!EmployeeRepository.canListAll(resolvedRole)) {
      throw new Error("PERMISSION_DENIED: Role is not authorized to list all tenant employees.");
    }

    try {
      const colRef = collection(db, "employees");
      const q = query(colRef, where("business_id", "==", cleanBusinessId));
      const snap = await getDocs(q);
      return snap.docs.map(doc => mapEmployee<Employee>({ id: doc.id, ...doc.data() }));
    } catch (err) {
      console.error("[EmployeeRepository.listAll] Error fetching employees:", err);
      throw err;
    }
  }

  static async getById(employeeId: string): Promise<Employee | null> {
    try {
      const docSnap = await getDoc(doc(db, "employees", employeeId));
      if (docSnap.exists()) return mapEmployee<Employee>({ id: docSnap.id, ...docSnap.data() });
      const snap = await getDocs(query(collection(db, "employees"), where("id", "==", employeeId)));
      if (snap.empty) return null;
      return mapEmployee<Employee>({ id: snap.docs[0].id, ...snap.docs[0].data() });
    } catch (e) {
      console.warn("[EmployeeRepository.getById] Fallback query error:", e);
      return null;
    }
  }

  static async assignBranch(employeeId: string, branchId: string, actor: any): Promise<void> {
    await this.updateEmployee(employeeId, { branchId });
  }

  static async assignDepartment(employeeId: string, departmentId: string, actor: any): Promise<void> {
    await this.updateEmployee(employeeId, { departmentId });
  }

  static async createEmployee(employee: Employee, actor?: any): Promise<Employee> {
    const bizId = employee.business_id || (employee as any).businessId;
    if (!bizId) {
      throw new Error("Multi-Tenancy Violation: business_id is required when creating an Employee.");
    }

    // Verify subscription seat limit before creating employee
    await this.assertSeatLimitNotExceeded(bizId, 1);

    // Integrity constraint check: validate parent business, branch, and department
    await IntegrityValidator.validateBusinessExists(bizId);
    const branchId = employee.branchId || employee.branch_id;
    if (branchId) {
      await IntegrityValidator.validateBranchExists(bizId, branchId);
    }
    const deptId = employee.departmentId || employee.department_id;
    if (deptId) {
      await IntegrityValidator.validateDepartmentExists(bizId, deptId);
    }

    const empProfileInfo = extractRawOperationalProfileFromRecord(employee);
    if (empProfileInfo.conflict) {
      throw new Error(
        "CONFLICTING_OPERATIONAL_PROFILE_FIELDS: Incohérence entre operational_profile et operationalProfile."
      );
    }
    const empCompat = validateRoleOperationalProfileCompatibility(
      employee.role || "EMPLOYEE",
      empProfileInfo.rawValue,
      {
        allowLegacyBarberAlias: true,
        allowMissingForExecutiveOrOversight: true
      }
    );
    if (!empCompat.valid) {
      throw new Error(`${empCompat.code}: ${empCompat.reason}`);
    }

    const id = employee.id || `emp_${Math.random().toString(36).substring(2, 9)}`;
    const newEmp = mapEmployee<Employee>({
      ...employee,
      id,
      role: empCompat.normalizedRole || employee.role,
      ...(empCompat.normalizedProfile
        ? {
            operational_profile: empCompat.normalizedProfile,
            operationalProfile: empCompat.normalizedProfile
          }
        : {}),
      business_id: bizId,
      businessId: bizId,
      branch_id: branchId,
      branchId: branchId,
      department_id: deptId,
      departmentId: deptId,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    // Validate with Zod schema before persisting to Firestore
    validateOrThrow(EmployeeIntegritySchema, {
      ...newEmp,
      businessId: bizId,
      branchId: branchId || "BRANCH_DEFAULT",
      departmentId: deptId || "DEP_DEFAULT",
      name: newEmp.name,
      email: newEmp.email,
      baseSalary: newEmp.baseSalary || 0
    }, "Employee");

    await setDoc(doc(db, "employees", id), newEmp);

    // Official cryptographically signed QR badges are issued atomically on the backend
    // via BadgeAdminService (/api/staff/badges/generate) with explicit ACTIVE status and qrPayloadHash.

    EventBus.publish(EventBus.createEvent({
      correlationId: `create_${id}`,
      actorId: actor?.uid,
      businessId: newEmp.business_id,
      module: "WORKFORCE",
      aggregate: "EMPLOYEE",
      type: "EmployeeCreated",
      payload: { employee: newEmp }
    }));

    return newEmp;
  }

  static async saveBadge(badge: any, actor?: any): Promise<void> {
    await setDoc(doc(db, "employee_badges", badge.id), badge);
  }

  static async saveContract(contract: any, actor?: any): Promise<void> {
    const docToSave = {
      ...contract,
      business_id: contract.business_id || contract.businessId,
      businessId: contract.businessId || contract.business_id,
      updatedAt: new Date().toISOString()
    };
    await setDoc(doc(db, "employee_contracts", contract.id), docToSave, { merge: true });
  }

  static async deleteContract(contractId: string): Promise<void> {
    await deleteDoc(doc(db, "employee_contracts", contractId));
  }

  static async createInvitationBatch(employee: any, invitation: any, badge: any, contract: any): Promise<void> {
    const batch = writeBatch(db);
    batch.set(doc(db, "employees", employee.id), employee);
    batch.set(doc(db, "invitations", invitation.id), invitation);
    batch.set(doc(db, "employee_badges", badge.id), badge);
    batch.set(doc(db, "employee_contracts", contract.id), contract);
    await batch.commit();
  }

  static async updateInvitationStatus(invitationId: string, data: any): Promise<void> {
    const status = typeof data === "string" ? data : data.status;
    await updateDoc(doc(db, "invitations", invitationId), { status, updatedAt: new Date().toISOString() });
  }

  static async requestInvitationAcceptance(params: {
    employeeId: string;
    employee: any;
    invitationId: string;
    invitation: any;
    badgeId: string;
    badge: any;
    contractId: string;
    contract: any;
  }): Promise<void> {
    EventBus.publish(EventBus.createEvent({
      correlationId: `orch_inv_${params.invitationId}`,
      businessId: params.employee.business_id,
      module: "WORKFORCE",
      aggregate: "INVITATION",
      type: "InvitationAcceptanceRequested",
      payload: params
    }));
  }

  static async _applyInvitationAcceptance(params: any): Promise<void> {
    const { employeeId, employee, invitationId, badgeId, badge, contractId, contract } = params;
    const batch = writeBatch(db);
    batch.update(doc(db, "employees", employeeId), { ...employee, status: "ACTIVE", updatedAt: new Date().toISOString() });
    batch.update(doc(db, "invitations", invitationId), { status: "ACCEPTED", updatedAt: new Date().toISOString() });
    batch.set(doc(db, "employee_badges", badgeId), badge);
    batch.set(doc(db, "employee_contracts", contractId), contract);
    await batch.commit();
  }

  static async saveAttendanceLog(log: any, actor?: any): Promise<void> {
    const { AttendanceRepository } = await import("./AttendanceRepository");
    await AttendanceRepository.saveRecord(log, actor);
  }

  static async createBulkImportBatch(
    employees: any[], 
    invitations: any[], 
    badges: any[], 
    contracts: any[],
    branchesToCreate: any[] = [],
    departmentsToCreate: any[] = []
  ): Promise<{
    committedBatches: number;
    totalBatches: number;
    committedEmployeesCount?: number;
    metaCommitted?: boolean;
  }> {
    for (const emp of employees) {
      const empProfileInfo = extractRawOperationalProfileFromRecord(emp);
      if (empProfileInfo.conflict) {
        throw new Error(
          `CONFLICTING_OPERATIONAL_PROFILE_FIELDS: Incohérence de profil opérationnel pour [${emp.name || emp.email}].`
        );
      }
      const compat = validateRoleOperationalProfileCompatibility(emp.role, empProfileInfo.rawValue, {
        allowLegacyBarberAlias: true,
        allowMissingForExecutiveOrOversight: true
      });
      if (!compat.valid) {
        throw new Error(`Erreur de validation (${compat.code}) pour [${emp.name || emp.email}]: ${compat.reason}`);
      }
    }

    const expectedBizId = (
      employees[0]?.business_id ||
      employees[0]?.businessId ||
      branchesToCreate[0]?.business_id ||
      branchesToCreate[0]?.businessId ||
      departmentsToCreate[0]?.business_id ||
      departmentsToCreate[0]?.businessId ||
      ""
    ).trim();

    const assertTenantConsistency = (entity: any, kind: string) => {
      const b1 = typeof entity?.business_id === "string" ? entity.business_id.trim() : "";
      const b2 = typeof entity?.businessId === "string" ? entity.businessId.trim() : "";
      if (b1 && b2 && b1 !== b2) {
        const err: any = new Error(`CONFLICTING_TENANT_FIELDS: Incohérence tenant sur ${kind} [${entity?.id || entity?.name || "inconnu"}].`);
        err.code = "FORBIDDEN_TENANT_ACCESS";
        throw err;
      }
      const resolved = b1 || b2;
      if (!resolved || (expectedBizId && resolved !== expectedBizId)) {
        const err: any = new Error(`FORBIDDEN_TENANT_ACCESS: ${kind} [${entity?.id || entity?.name}] n'appartient pas à l'entreprise '${expectedBizId}'.`);
        err.code = "FORBIDDEN_TENANT_ACCESS";
        throw err;
      }
    };

    employees.forEach((e) => assertTenantConsistency(e, "Employee"));
    branchesToCreate.forEach((b) => assertTenantConsistency(b, "Branch"));
    departmentsToCreate.forEach((d) => assertTenantConsistency(d, "Department"));

    if (employees.length > 0 && expectedBizId) {
      await this.assertSeatLimitNotExceeded(expectedBizId, employees.length);
    }

    const uniqueBranchIds = new Set<string>();
    const uniqueDeptIds = new Set<string>();

    const branchMap = new Map<string, any>();
    branchesToCreate.forEach(b => branchMap.set(b.id, b));

    const deptMap = new Map<string, any>();
    departmentsToCreate.forEach(d => deptMap.set(d.id, d));

    employees.forEach(emp => {
      const bId = emp.branchId || emp.branch_id;
      const dId = emp.departmentId || emp.department_id;
      if (bId) uniqueBranchIds.add(bId);
      if (dId) uniqueDeptIds.add(dId);
    });

    // 1. Verify all Branches exist (matching tenant & active) or are in creation batch (idempotent check)
    const branchesActuallyToWrite: any[] = [];
    for (const branch of branchesToCreate) {
      const existing = await BranchRepository.getById(branch.id).catch(() => null);
      if (existing) {
        const existingBiz = existing.business_id || (existing as any).businessId;
        if (existingBiz && existingBiz !== expectedBizId) {
          const err: any = new Error(`FORBIDDEN_TENANT_ACCESS: La succursale [${branch.id}] appartient à une autre entreprise.`);
          err.code = "FORBIDDEN_TENANT_ACCESS";
          throw err;
        }
        // Idempotent retry: preserve canonical existing branch doc without overwriting
        continue;
      }
      branchesActuallyToWrite.push(branch);
    }

    for (const bId of uniqueBranchIds) {
      if (branchMap.has(bId)) {
        continue;
      }
      const branch = await BranchRepository.getById(bId);
      if (!branch) {
        throw new Error(`Erreur d'intégrité : La succursale [${bId}] n'existe pas. Import annulé.`);
      }
      const branchBiz = branch.business_id || (branch as any).businessId;
      if (branchBiz && expectedBizId && branchBiz !== expectedBizId) {
        const err: any = new Error(`FORBIDDEN_TENANT_ACCESS: La succursale [${bId}] n'appartient pas à cette entreprise.`);
        err.code = "FORBIDDEN_TENANT_ACCESS";
        throw err;
      }
    }

    // 2. Verify all Departments exist (matching tenant) or are in creation batch (idempotent check)
    const deptsActuallyToWrite: any[] = [];
    for (const dept of departmentsToCreate) {
      const existing = await DepartmentRepository.getById(dept.id).catch(() => null);
      if (existing) {
        const existingBiz = existing.business_id || (existing as any).businessId;
        if (existingBiz && existingBiz !== expectedBizId) {
          const err: any = new Error(`FORBIDDEN_TENANT_ACCESS: Le département [${dept.id}] appartient à une autre entreprise.`);
          err.code = "FORBIDDEN_TENANT_ACCESS";
          throw err;
        }
        continue;
      }
      deptsActuallyToWrite.push(dept);
    }

    const fetchedDepts = new Map<string, any>();
    for (const dId of uniqueDeptIds) {
      if (deptMap.has(dId)) {
        fetchedDepts.set(dId, deptMap.get(dId));
        continue;
      }
      const dept = await DepartmentRepository.getById(dId);
      if (!dept) {
        throw new Error(`Erreur d'intégrité : Le département [${dId}] n'existe pas. Import annulé.`);
      }
      const deptBiz = dept.business_id || (dept as any).businessId;
      if (deptBiz && expectedBizId && deptBiz !== expectedBizId) {
        const err: any = new Error(`FORBIDDEN_TENANT_ACCESS: Le département [${dId}] n'appartient pas à cette entreprise.`);
        err.code = "FORBIDDEN_TENANT_ACCESS";
        throw err;
      }
      fetchedDepts.set(dId, dept);
    }

    // 3. Verify Budget Rule (EMPLOYEE role only assigned to active budget departments)
    for (const emp of employees) {
      if (emp.role === "EMPLOYEE") {
         const dId = emp.departmentId || emp.department_id;
         const dept = fetchedDepts.get(dId);
         if (dept) {
            let activeBudget = false;
            if (dept.budget && dept.budget > 0) activeBudget = true;
            if (dept.metadata?.budget && dept.metadata.budget > 0) activeBudget = true;
            
            if (dept.cost_center_id) {
               const cc = await CostCenterRepository.getById(dept.cost_center_id);
               if (cc && cc.budget > 0 && cc.status === "ACTIVE") activeBudget = true;
            }

            if (dept.is_system_generated || dept.source === "BULK_IMPORT" || dept.source === "SYSTEM_IMPORT" || dept.source === "GL_IMPORT") {
              activeBudget = true;
            }

            if (!activeBudget) {
               throw new Error(`Erreur de validation : L'employé [${emp.name}] avec le rôle EMPLOYEE ne peut être assigné qu'à un département avec un budget actif (Département: ${dept.name}). Les MANAGERs peuvent être assignés librement.`);
            }
         }
      }
    }

    const CHUNK_SIZE = 45;
    const META_CHUNK_LIMIT = 200;
    const totalEmployees = employees.length;
    const metaEntities: Array<{ collectionName: "branches" | "departments"; docData: any }> = [
      ...branchesActuallyToWrite.map((b) => ({
        collectionName: "branches" as const,
        docData: stripUndefinedFields({
          ...b,
          business_id: expectedBizId || b.business_id || b.businessId,
          businessId: expectedBizId || b.businessId || b.business_id
        })
      })),
      ...deptsActuallyToWrite.map((d) => ({
        collectionName: "departments" as const,
        docData: stripUndefinedFields({
          ...d,
          business_id: expectedBizId || d.business_id || d.businessId,
          businessId: expectedBizId || d.businessId || d.business_id
        })
      }))
    ];

    const metaChunks = Math.ceil(metaEntities.length / META_CHUNK_LIMIT);
    const employeeChunks = Math.ceil(totalEmployees / CHUNK_SIZE);
    const totalBatches = metaChunks + employeeChunks;
    let committedBatches = 0;
    let committedEmployeesCount = 0;
    let metaCommitted = metaEntities.length === 0;

    // Phase 1: Metadata setup batch(es) (branches and departments, max 200 ops per batch)
    for (let m = 0; m < metaEntities.length; m += META_CHUNK_LIMIT) {
      const metaSlice = metaEntities.slice(m, m + META_CHUNK_LIMIT);
      const metaBatch = writeBatch(db);
      for (const item of metaSlice) {
        metaBatch.set(doc(db, item.collectionName, item.docData.id), item.docData);
      }

      try {
        await metaBatch.commit();
        committedBatches++;
      } catch (err: any) {
        err.batchProgress = {
          committedBatches,
          totalBatches,
          committedEmployeesCount,
          metaCommitted: false,
          failedBatchIndex: committedBatches + 1
        };
        throw err;
      }
    }
    metaCommitted = true;

    // Phase 2: Sequential Employee Chunks (max 45 employees = max 135 ops per batch <= 200 safety limit)
    // Note: employee_badges are strictly server-authoritative (firestore.rules denies all client writes)
    // and are issued post-commit via POST /api/staff/badges/generate.
    for (let i = 0; i < totalEmployees; i += CHUNK_SIZE) {
      const empChunk = employees.slice(i, i + CHUNK_SIZE);
      const invChunk = invitations.slice(i, i + CHUNK_SIZE);
      const contractChunk = contracts.slice(i, i + CHUNK_SIZE);

      const batch = writeBatch(db);
      let batchOpCount = 0;

      empChunk.forEach(emp => {
        const normalizedEmp = stripUndefinedFields({ ...emp });
        if (emp.branchId !== undefined) normalizedEmp.branch_id = emp.branchId;
        else if (emp.branch_id !== undefined) normalizedEmp.branchId = emp.branch_id;
        if (emp.departmentId !== undefined) normalizedEmp.department_id = emp.departmentId;
        else if (emp.department_id !== undefined) normalizedEmp.departmentId = emp.department_id;
        normalizedEmp.business_id = emp.business_id || emp.businessId;
        normalizedEmp.businessId = normalizedEmp.business_id;
        normalizedEmp.updated_at = new Date().toISOString();
        batch.set(doc(db, "employees", emp.id), normalizedEmp);
        batchOpCount++;
      });

      invChunk.forEach(inv => {
        const normalizedInv = stripUndefinedFields({ ...inv });
        if (!normalizedInv.senderId && auth?.currentUser?.uid) {
          normalizedInv.senderId = auth.currentUser.uid;
        }
        batch.set(doc(db, "invitations", inv.id), normalizedInv);
        batchOpCount++;
      });

      contractChunk.forEach(contract => {
        batch.set(doc(db, "employee_contracts", contract.id), stripUndefinedFields(contract));
        batchOpCount++;
      });

      const chunkIndex = Math.floor(i / CHUNK_SIZE) + 1;
      const totalChunks = Math.ceil(totalEmployees / CHUNK_SIZE);

      if (batchOpCount > 200) {
        const limitErr: any = new Error(`Batch safety limit exceeded: ${batchOpCount} operations > 200 limit (safety limit)`);
        limitErr.batchProgress = {
          committedBatches,
          totalBatches,
          committedEmployeesCount,
          metaCommitted,
          failedBatchIndex: committedBatches + 1
        };
        throw limitErr;
      }

      try {
        await batch.commit();
        committedBatches++;
        committedEmployeesCount += empChunk.length;
      } catch (err: any) {
        err.batchProgress = {
          committedBatches,
          totalBatches,
          committedEmployeesCount,
          metaCommitted,
          failedBatchIndex: committedBatches + 1
        };
        throw err;
      }

      try {
        const bulkLog = await ForensicLogRepository.createAndSignLog({
          business_id: expectedBizId,
          actorId: "sys_bulk",
          userName: "Moteur Import FinOps",
          userRole: "SYSTEM",
          action: "HR_EMPLOYEE_ONBOARD_BULK_CHUNK",
          beforeState: "{}",
          afterState: JSON.stringify({
            chunkIndex,
            totalChunks,
            chunkEmployeeCount: empChunk.length,
            totalImportedSoFar: i + empChunk.length,
            totalEmployees
          }),
          timestamp: new Date().toISOString(),
          details: `Import employé lot ${chunkIndex}/${totalChunks} (${empChunk.length} employés)`
        });
        await ForensicLogRepository.writeForensicLog(bulkLog);
      } catch (logErr) {
        console.warn("[EmployeeRepository] Bulk import forensic log skipped:", logErr);
      }
    }

    EventBus.publish(EventBus.createEvent({
      correlationId: "bulk_import",
      businessId: expectedBizId,
      module: "WORKFORCE",
      aggregate: "EMPLOYEE",
      type: "EmployeesBulkImported",
      payload: { 
        count: employees.length,
        branchesCount: branchesToCreate.length,
        departmentsCount: departmentsToCreate.length,
        committedBatches,
        totalBatches
      }
    }));

    return { committedBatches, totalBatches, committedEmployeesCount, metaCommitted };
  }
}

