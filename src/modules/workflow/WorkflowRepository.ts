
import { auth, db, handleFirestoreError, logFirestoreError, OperationType, withFirestoreRetry } from "../../lib/firebase";
import { 
  collection, 
  doc, 
  setDoc, 
  getDoc,
  updateDoc, 
  query, 
  where, 
  getDocs,
  limit,
  orderBy
} from "firebase/firestore";
import { WorkflowInstance, WorkflowDefinition, WorkflowStatus } from "./types";
import { CacheInvalidationService } from "../../services/performance/CacheInvalidationService";

const ACTIVE_WORKFLOW_STATUSES: readonly WorkflowStatus[] = [
  "PENDING",
  "RUNNING",
  "WAITING_APPROVAL",
];

function requireValidStringParam(value: unknown, fieldName: string, methodName: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`[WorkflowRepository.${methodName}] Invalid "${fieldName}": expected non-empty string, received ${value === null ? "null" : typeof value}.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new TypeError(`[WorkflowRepository.${methodName}] Invalid "${fieldName}": must be a non-empty string.`);
  }
  return trimmed;
}

export class WorkflowRepository {
  private static INSTANCE_COLLECTION = "workflow_instances";
  private static DEFINITION_COLLECTION = "workflow_definitions";
  private static cache = new Map<string, { data: any; timestamp: number }>();
  private static CACHE_TTL_MS = 30000;

  public static invalidateCache(): void {
    this.cache.clear();
  }

  static async saveInstance(instance: WorkflowInstance): Promise<void> {
    if (!auth.currentUser || !instance?.id || !instance?.businessId) {
      return;
    }
    const safeId = requireValidStringParam(instance.id, "instance.id", "saveInstance");
    const safeBusinessId = requireValidStringParam(
      instance.businessId || (instance as any).business_id,
      "instance.businessId",
      "saveInstance"
    );
    const path = `${this.INSTANCE_COLLECTION}/${safeId}`;
    const payload = {
      ...instance,
      id: safeId,
      business_id: safeBusinessId,
      businessId: safeBusinessId,
      updatedAt: new Date().toISOString()
    };
    try {
      await withFirestoreRetry(
        () => setDoc(doc(db, this.INSTANCE_COLLECTION, safeId), payload),
        { tag: "WorkflowRepository.saveInstance" }
      );
      this.invalidateCache();
      CacheInvalidationService.sweepLocal(safeBusinessId);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  static async getInstance(id: string): Promise<WorkflowInstance | null> {
    const safeId = requireValidStringParam(id, "id", "getInstance");
    const cacheKey = `inst_${safeId}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.CACHE_TTL_MS) {
      return cached.data;
    }

    try {
      const snap = await withFirestoreRetry(
        () => getDoc(doc(db, this.INSTANCE_COLLECTION, safeId)),
        { tag: "WorkflowRepository.getInstance" }
      );
      if (!snap.exists()) return null;
      const data = snap.data() as WorkflowInstance;
      this.cache.set(cacheKey, { data, timestamp: Date.now() });
      return data;
    } catch (error) {
      logFirestoreError(error, OperationType.GET, `${this.INSTANCE_COLLECTION}/${safeId}`);
      throw error;
    }
  }

  static async updateInstanceStatus(id: string, status: WorkflowStatus, historyEntry?: any): Promise<void> {
    if (!auth.currentUser) {
      return;
    }
    const safeId = requireValidStringParam(id, "id", "updateInstanceStatus");
    const safeStatus = requireValidStringParam(status, "status", "updateInstanceStatus") as WorkflowStatus;
    const path = `${this.INSTANCE_COLLECTION}/${safeId}`;
    try {
      const ref = doc(db, this.INSTANCE_COLLECTION, safeId);
      const snap = await withFirestoreRetry(
        () => getDoc(ref),
        { tag: "WorkflowRepository.updateInstanceStatus:get" }
      );
      if (!snap.exists()) return;
      const current = snap.data() as WorkflowInstance;
      
      const newHistory = historyEntry ? [...(current.history || []), historyEntry] : current.history;
      await withFirestoreRetry(
        () => updateDoc(ref, {
          status: safeStatus,
          updatedAt: new Date().toISOString(),
          history: newHistory
        }),
        { tag: "WorkflowRepository.updateInstanceStatus:update" }
      );
      this.invalidateCache();
      CacheInvalidationService.sweepLocal(current.businessId);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  static async findActiveByEntity(entityId: string, businessId: string): Promise<WorkflowInstance[]> {
    const safeEntityId = requireValidStringParam(entityId, "entityId", "findActiveByEntity");
    const safeBusinessId = requireValidStringParam(businessId, "businessId", "findActiveByEntity");
    try {
      const q = query(
        collection(db, this.INSTANCE_COLLECTION),
        where("businessId", "==", safeBusinessId),
        where("entityId", "==", safeEntityId),
        where("status", "in", [...ACTIVE_WORKFLOW_STATUSES])
      );
      const snap = await withFirestoreRetry(
        () => getDocs(q),
        { tag: "WorkflowRepository.findActiveByEntity" }
      );
      return snap.docs.map(d => d.data() as WorkflowInstance);
    } catch (error) {
      logFirestoreError(error, OperationType.GET, this.INSTANCE_COLLECTION);
      throw error;
    }
  }

  static async findAllActive(businessId: string): Promise<WorkflowInstance[]> {
    const safeBusinessId = requireValidStringParam(businessId, "businessId", "findAllActive");
    try {
      const q = query(
        collection(db, this.INSTANCE_COLLECTION),
        where("businessId", "==", safeBusinessId),
        where("status", "in", [...ACTIVE_WORKFLOW_STATUSES])
      );
      const snap = await withFirestoreRetry(
        () => getDocs(q),
        { tag: "WorkflowRepository.findAllActive" }
      );
      return snap.docs.map(d => d.data() as WorkflowInstance);
    } catch (error) {
      logFirestoreError(error, OperationType.GET, this.INSTANCE_COLLECTION);
      throw error;
    }
  }

  static async listInstances(businessId: string, filterStatus?: string, limitTo: number = 50): Promise<WorkflowInstance[]> {
    const safeBusinessId = requireValidStringParam(businessId, "businessId", "listInstances");
    const safeLimit = Number.isInteger(limitTo) && limitTo > 0 ? limitTo : 50;
    const hasSpecificFilter =
      filterStatus !== undefined &&
      filterStatus !== null &&
      filterStatus !== "ALL";
    const safeFilterStatus = hasSpecificFilter
      ? requireValidStringParam(filterStatus, "filterStatus", "listInstances")
      : undefined;

    try {
      const q = safeFilterStatus
        ? query(
            collection(db, this.INSTANCE_COLLECTION),
            where("businessId", "==", safeBusinessId),
            where("status", "==", safeFilterStatus),
            limit(safeLimit)
          )
        : query(
            collection(db, this.INSTANCE_COLLECTION),
            where("businessId", "==", safeBusinessId),
            limit(safeLimit)
          );
      const snap = await withFirestoreRetry(
        () => getDocs(q),
        { tag: "WorkflowRepository.listInstances" }
      );
      return snap.docs.map(d => d.data() as WorkflowInstance);
    } catch (error) {
      logFirestoreError(error, OperationType.GET, this.INSTANCE_COLLECTION);
      throw error;
    }
  }

  // Definition Management
  static async saveDefinition(definition: WorkflowDefinition & { businessId?: string; business_id?: string }): Promise<void> {
    if (!auth.currentUser || !definition?.id) {
      return;
    }
    const path = `${this.DEFINITION_COLLECTION}/${definition.id}`;
    try {
      await withFirestoreRetry(
        () => setDoc(doc(db, this.DEFINITION_COLLECTION, definition.id), definition),
        { tag: "WorkflowRepository.saveDefinition" }
      );
      this.invalidateCache();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  static async getDefinition(id: string): Promise<WorkflowDefinition | null> {
    const safeId = requireValidStringParam(id, "id", "getDefinition");
    try {
      const snap = await withFirestoreRetry(
        () => getDoc(doc(db, this.DEFINITION_COLLECTION, safeId)),
        { tag: "WorkflowRepository.getDefinition" }
      );
      return snap.exists() ? (snap.data() as WorkflowDefinition) : null;
    } catch (error) {
      logFirestoreError(error, OperationType.GET, `${this.DEFINITION_COLLECTION}/${safeId}`);
      throw error;
    }
  }

  static async listDefinitions(businessId: string): Promise<WorkflowDefinition[]> {
    const safeBusinessId = requireValidStringParam(businessId, "businessId", "listDefinitions");
    try {
      const q = query(
        collection(db, this.DEFINITION_COLLECTION),
        where("businessId", "==", safeBusinessId)
      );
      const snap = await withFirestoreRetry(
        () => getDocs(q),
        { tag: "WorkflowRepository.listDefinitions" }
      );
      return snap.docs.map(d => d.data() as WorkflowDefinition);
    } catch (error) {
      logFirestoreError(error, OperationType.GET, this.DEFINITION_COLLECTION);
      throw error;
    }
  }

  // Idempotent Seeding Helper
  static async seedDefaultWorkflows(businessId: string): Promise<void> {
    if (!auth.currentUser) {
      return;
    }
    const leaveWfId = `wf_leave_${businessId}`;
    const onboardingWfId = `wf_onboarding_${businessId}`;

    const existingLeave = await this.getDefinition(leaveWfId);
    if (!existingLeave) {
      await this.saveDefinition({
        id: leaveWfId,
        businessId,
        business_id: businessId,
        name: "Approbation de Congés",
        description: "Processus d'approbation multi-niveaux pour les demandes de congés",
        triggerEvent: "LeaveRequested",
        version: "1.0.0",
        isActive: true,
        compensationStrategy: "AUTOMATIC"
      });
    }

    const existingOnboarding = await this.getDefinition(onboardingWfId);
    if (!existingOnboarding) {
      await this.saveDefinition({
        id: onboardingWfId,
        businessId,
        business_id: businessId,
        name: "Onboarding Employé",
        description: "Processus d'intégration et d'activation des nouveaux employés",
        triggerEvent: "EmployeeCreated",
        version: "1.0.0",
        isActive: true,
        compensationStrategy: "NONE"
      });
    }
  }
}

