import { auth, db, logFirestoreError, OperationType } from "../../lib/firebase";
import { collection, doc, limit, Unsubscribe } from "firebase/firestore";
import { EventBus } from "./EventBus";
import { AdminRepository } from "../admin/AdminRepository";
import { realtimeManager, tenantQuery } from "../../services/firestore/realtimeManager";
import { isFirestoreQuotaExhausted } from "../../utils/resilientFirestore";

class EnterpriseSynchronizationEngine {
  private static instance: EnterpriseSynchronizationEngine;
  private activeListeners: Map<string, Unsubscribe> = new Map();
  private currentBusinessId: string | null = null;
  private healthInterval: any = null;
  private lastPayloadHashes: Map<string, string> = new Map();

  private constructor() {}

  public static getInstance(): EnterpriseSynchronizationEngine {
    if (!EnterpriseSynchronizationEngine.instance) {
      EnterpriseSynchronizationEngine.instance = new EnterpriseSynchronizationEngine();
    }
    return EnterpriseSynchronizationEngine.instance;
  }

  /**
   * Orchestrate synchronization for core business metadata consumed by BusinessContext.
   * Domain collections (employees, ledger, payroll, attendance, leaves, etc.) are
   * subscribed directly via deduplicated useRealtimeSubscription hooks to prevent
   * duplicate full-collection reads against Firestore daily quota limits.
   */
  public startSync(businessId: string): void {
    if (!businessId || businessId === "none" || !auth.currentUser) {
      return;
    }

    if (this.currentBusinessId === businessId) return;
    
    this.stopSync();
    this.currentBusinessId = businessId;
    
    console.log(`[SynchronizationEngine] Starting core real-time sync for business: ${businessId}`);

    // 1. Sync Branches (bounded)
    this.registerListener("branches", realtimeManager.subscribe(
      `branches:${businessId}`,
      tenantQuery(collection(db, "branches"), businessId, limit(100)),
      (snap) => {
        const data = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
        this.publishSyncEvent("BRANCHES", data);
      },
      (error) => logFirestoreError(error, OperationType.LIST, "branches")
    ));

    // 2. Sync Departments (bounded)
    this.registerListener("departments", realtimeManager.subscribe(
      `departments:${businessId}`,
      tenantQuery(collection(db, "departments"), businessId, limit(100)),
      (snap) => {
        const data = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
        this.publishSyncEvent("DEPARTMENTS", data);
      },
      (error) => logFirestoreError(error, OperationType.LIST, "departments")
    ));

    // 3. Sync Settings Doc
    this.registerListener("settings", realtimeManager.subscribe(
      `business_settings:${businessId}`,
      doc(db, "business_settings", businessId),
      (snap) => {
        if (snap.exists()) {
          this.publishSyncEvent("SETTINGS", { id: snap.id, ...snap.data() });
        }
      },
      (error) => logFirestoreError(error, OperationType.GET, `business_settings/${businessId}`)
    ));

    // 4. Sync Business Doc
    this.registerListener("business_doc", realtimeManager.subscribe(
      `businesses:${businessId}`,
      doc(db, "businesses", businessId),
      (snap) => {
        if (snap.exists()) {
          this.publishSyncEvent("BUSINESS", { id: snap.id, ...snap.data() });
        }
      },
      (error) => logFirestoreError(error, OperationType.GET, `businesses/${businessId}`)
    ));

    // Health Reporting (throttled to preserve Firestore write quota)
    this.registerHealthHeartbeat();

    console.log(`[SynchronizationEngine] Core sync established for ${businessId} (${this.activeListeners.size} streams)`);
  }

  private registerHealthHeartbeat(): void {
    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }

    const interval = setInterval(async () => {
      if (!auth.currentUser || !this.currentBusinessId || this.currentBusinessId === "none") return;
      if (isFirestoreQuotaExhausted()) return;
      await AdminRepository.reportHealth({
        name: "SYNC_ENGINE",
        businessId: this.currentBusinessId,
        status: "GREEN",
        lastUpdate: new Date().toISOString(),
        metrics: { listeners: this.activeListeners.size }
      });
    }, 5 * 60 * 1000);

    this.healthInterval = interval;
  }

  private registerListener(key: string, unsub: Unsubscribe): void {
    this.activeListeners.set(key, unsub);
  }

  private publishSyncEvent(aggregate: string, data: any): void {
    try {
      // Fingerprint payload to prevent redundant event spam if underlying data hasn't changed
      const payloadHash = JSON.stringify(data);
      const lastHash = this.lastPayloadHashes.get(aggregate);
      if (lastHash === payloadHash) {
        return; // Suppress duplicate event publication
      }
      this.lastPayloadHashes.set(aggregate, payloadHash);

      EventBus.publish(EventBus.createEvent({
        correlationId: `sync_${aggregate}_${Date.now()}`,
        businessId: this.currentBusinessId || undefined,
        module: "SYNC_ENGINE",
        aggregate,
        type: `${aggregate}_Synced`,
        payload: data
      }));
    } catch (err) {
      console.warn(`[SynchronizationEngine] Error publishing sync event for ${aggregate}:`, err);
    }
  }

  public stopSync(): void {
    this.activeListeners.forEach(unsub => {
      try {
        unsub();
      } catch (e) {
        console.warn("[SynchronizationEngine] Unsubscribe error:", e);
      }
    });
    this.activeListeners.clear();
    this.lastPayloadHashes.clear();
    realtimeManager.cleanupUnusedListeners();

    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }
    this.currentBusinessId = null;
  }
}

export const SynchronizationEngine = EnterpriseSynchronizationEngine.getInstance();
