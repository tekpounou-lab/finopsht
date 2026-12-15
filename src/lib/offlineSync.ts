import { openDB, DBSchema, IDBPDatabase } from 'idb';
import { auth } from './firebase';

export type SyncErrorType = "NETWORK_ERROR" | "VALIDATION_ERROR" | "PERMISSION_ERROR" | "CONFLICT_ERROR" | "UNKNOWN_ERROR";

export interface OfflineAttendanceQueueRecord {
  id: string; // Acts as offlineEventId & idempotency key
  business_id: string;
  employeeId: string;
  branchId?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
  timestamp: string;
  type: "CHECK_IN" | "CHECK_OUT";
  method: "QR" | "NFC" | "MANUAL" | "BIOMETRIC";
  deviceId?: string;
  location?: string;
  badgeId?: string;
  qrSignature?: string;
  badgePayload?: string;
  idempotencyKey?: string;
  verificationImage?: string;
  syncStatus: "PENDING" | "FAILED";
  lat?: number;
  lng?: number;
  retryCount: number;
  localCreatedAt: number;
  errorType?: SyncErrorType;
  errorMessage?: string;
}

interface FinopsSyncDB extends DBSchema {
  attendance_queue: {
    key: string;
    value: OfflineAttendanceQueueRecord;
  };
}

let dbPromise: Promise<IDBPDatabase<FinopsSyncDB>> | null = null;

export const initOfflineDB = async () => {
  if (typeof window === 'undefined') return null;
  dbPromise = openDB<FinopsSyncDB>('finops-offline-db', 1, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('attendance_queue')) {
        db.createObjectStore('attendance_queue', { keyPath: 'id' });
      }
    },
  });
  return dbPromise;
};

export const queueAttendanceLog = async (
  record: Omit<OfflineAttendanceQueueRecord, "syncStatus" | "retryCount" | "localCreatedAt" | "actorId"> & { actorId?: string }
) => {
  const actorUid = record.actorId || auth?.currentUser?.uid;
  if (!actorUid) {
    throw new Error("AUTH_REQUIRED: Impossible de mettre en file d'attente un pointage hors-ligne sans opérateur authentifié.");
  }

  if (!dbPromise) await initOfflineDB();
  const idb = await dbPromise;
  if (!idb) return;
  await idb.put('attendance_queue', {
    ...record,
    actorId: actorUid,
    idempotencyKey: record.idempotencyKey || `offline_${record.id}`,
    syncStatus: 'PENDING',
    retryCount: 0,
    localCreatedAt: Date.now(),
  });

  // Try to sync immediately if online
  if (typeof navigator !== 'undefined' && navigator.onLine) {
    syncAttendanceQueue();
  }
};

export interface OfflineSyncResult {
  processed: number;
  synced: number;
  failed: number;
  remaining: number;
}

export interface OfflineSyncDeps {
  db?: Pick<IDBPDatabase<FinopsSyncDB>, "transaction" | "delete" | "put">;
  actorUid?: string;
  actorDisplayName?: string;
  actorEmail?: string;
  attendanceRepository?: {
    checkIn: (params: any) => Promise<any>;
    checkOut: (params: any) => Promise<any>;
    getActiveSession: (employeeId: string) => Promise<string | null>;
  };
}

export function sortOfflineAttendanceQueue(records: OfflineAttendanceQueueRecord[]): OfflineAttendanceQueueRecord[] {
  return [...records].sort((a, b) => {
    const aTime = Number.isFinite(a.localCreatedAt) && a.localCreatedAt > 0
      ? a.localCreatedAt
      : (Date.parse(a.timestamp) || 0);
    const bTime = Number.isFinite(b.localCreatedAt) && b.localCreatedAt > 0
      ? b.localCreatedAt
      : (Date.parse(b.timestamp) || 0);
    if (aTime !== bTime) return aTime - bTime;
    // Always process CHECK_IN before CHECK_OUT when captured in the same millisecond
    if (a.type !== b.type) {
      return a.type === "CHECK_IN" ? -1 : 1;
    }
    return String(a.id || "").localeCompare(String(b.id || ""));
  });
}

let isSyncRunning = false;

export const syncAttendanceQueue = async (deps?: OfflineSyncDeps): Promise<OfflineSyncResult> => {
  const sessionActorUid = deps?.actorUid ?? auth?.currentUser?.uid;
  if (!sessionActorUid) {
    // Do not attempt sync without a live authenticated Firebase session; never impersonate another user
    return { processed: 0, synced: 0, failed: 0, remaining: 0 };
  }

  if (isSyncRunning && !deps?.db) {
    return { processed: 0, synced: 0, failed: 0, remaining: 0 };
  }

  const idb = deps?.db ?? (dbPromise ? await dbPromise : await initOfflineDB());
  if (!idb) return { processed: 0, synced: 0, failed: 0, remaining: 0 };

  if (!deps?.db) isSyncRunning = true;

  try {
    // STEP 1: Read all queued records inside a short-lived readonly transaction and close it BEFORE any network I/O
    const readTx = idb.transaction('attendance_queue', 'readonly');
    const allQueued = await readTx.objectStore('attendance_queue').getAll();
    await readTx.done;

    const pendingRecords = sortOfflineAttendanceQueue(
      allQueued.filter((r) => r.syncStatus === 'PENDING' || r.syncStatus === 'FAILED')
    );

    if (pendingRecords.length === 0) {
      return { processed: 0, synced: 0, failed: 0, remaining: 0 };
    }

    const repo = deps?.attendanceRepository ?? (await import('../repositories/AttendanceRepository')).AttendanceRepository;
    const syncedSessionsByEmployee = new Map<string, string>();
    let syncedCount = 0;
    let failedCount = 0;

    // STEP 2: Process each queued record sequentially outside of any IDB transaction
    for (const originalRecord of pendingRecords) {
      const record: OfflineAttendanceQueueRecord = { ...originalRecord };
      try {
        if (!record.actorId || record.actorId !== sessionActorUid) {
          throw Object.assign(
            new Error("PERMISSION_DENIED: L'utilisateur connecté ne correspond pas à l'opérateur d'origine du pointage hors-ligne."),
            { code: 'permission-denied' }
          );
        }

        const actor = {
          id: sessionActorUid,
          name: record.actorName || deps?.actorDisplayName || auth?.currentUser?.displayName || deps?.actorEmail || auth?.currentUser?.email || sessionActorUid,
          role: record.actorRole || "",
          businessId: record.business_id
        };

        const localCapturedAt = record.timestamp || new Date(record.localCreatedAt || Date.now()).toISOString();
        const geo = record.lat && record.lng ? { latitude: record.lat, longitude: record.lng } : null;
        const idempotencyKey = record.idempotencyKey || `offline_${record.id}`;
        const offlineEventId = record.id;

        if (record.type === "CHECK_IN") {
          const checkInRes = await repo.checkIn({
            employeeId: record.employeeId,
            businessId: record.business_id,
            branchId: record.branchId || "",
            method: record.method || "QR",
            deviceId: record.deviceId || "offline",
            location: record.location || "Offline Scan",
            locationGeo: geo,
            actor,
            badgeId: record.badgeId,
            qrSignature: record.qrSignature,
            badgePayload: record.badgePayload,
            idempotencyKey,
            offlineCaptured: true,
            offlineEventId,
            localCapturedAt
          });
          if (checkInRes?.sessionId) {
            syncedSessionsByEmployee.set(record.employeeId, checkInRes.sessionId);
          }
        } else {
          // Resolve session created earlier in this batch or via server lookup
          const activeSessionId =
            syncedSessionsByEmployee.get(record.employeeId) ||
            (await repo.getActiveSession(record.employeeId));

          if (!activeSessionId) {
            throw Object.assign(
              new Error("CONFLICT: Aucune session active trouvée pour cette sortie hors-ligne. Vérifiez que l'entrée a bien été synchronisée."),
              { code: 'already-exists' }
            );
          }

          await repo.checkOut({
            sessionId: activeSessionId,
            employeeId: record.employeeId,
            businessId: record.business_id,
            method: record.method || "QR",
            locationGeo: geo,
            actor,
            deviceId: record.deviceId || "offline",
            badgeId: record.badgeId,
            qrSignature: record.qrSignature,
            badgePayload: record.badgePayload,
            idempotencyKey,
            offlineCaptured: true,
            offlineEventId,
            localCapturedAt
          });
          syncedSessionsByEmployee.delete(record.employeeId);
        }

        // STEP 3a: Delete synced record in a fresh short-lived readwrite transaction
        const delTx = idb.transaction('attendance_queue', 'readwrite');
        await delTx.objectStore('attendance_queue').delete(record.id);
        await delTx.done;
        syncedCount += 1;
      } catch (e: any) {
        console.error("Failed to sync attendance record", record.id, e);
        record.syncStatus = 'FAILED';
        record.retryCount = (record.retryCount || 0) + 1;

        let errType: SyncErrorType = "UNKNOWN_ERROR";
        const msg = String(e?.message || "");
        if (e?.code === 'permission-denied' || msg.includes('PERMISSION') || msg.includes('FORBIDDEN')) {
          errType = "PERMISSION_ERROR";
        } else if (
          e?.code === 'unavailable' ||
          msg.toLowerCase().includes('network') ||
          msg.toLowerCase().includes('failed to fetch') ||
          msg.toLowerCase().includes('timeout')
        ) {
          errType = "NETWORK_ERROR";
        } else if (
          msg.includes('validation') ||
          msg.includes('BADGE') ||
          msg.includes('OFFLINE_WINDOW_EXCEEDED') ||
          msg.includes('FUTURE_TIMESTAMP') ||
          msg.includes('PAYROLL_PERIOD_LOCKED')
        ) {
          errType = "VALIDATION_ERROR";
        } else if (e?.code === 'already-exists' || msg.includes('CONFLICT') || msg.includes('No active session')) {
          errType = "CONFLICT_ERROR";
        }

        record.errorType = errType;
        record.errorMessage = msg || "Unknown error";

        // STEP 3b: Persist retry metadata in a fresh short-lived readwrite transaction (never drop silently)
        const failTx = idb.transaction('attendance_queue', 'readwrite');
        await failTx.objectStore('attendance_queue').put(record);
        await failTx.done;
        failedCount += 1;
      }
    }

    return {
      processed: pendingRecords.length,
      synced: syncedCount,
      failed: failedCount,
      remaining: failedCount
    };
  } finally {
    if (!deps?.db) isSyncRunning = false;
  }
};

export const getPendingOfflineAttendanceCount = async (): Promise<number> => {
  if (typeof window === 'undefined') return 0;
  try {
    if (!dbPromise) await initOfflineDB();
    const idb = await dbPromise;
    if (!idb) return 0;
    const tx = idb.transaction('attendance_queue', 'readonly');
    const all = await tx.objectStore('attendance_queue').getAll();
    await tx.done;
    return all.filter((r) => r.syncStatus === 'PENDING' || r.syncStatus === 'FAILED').length;
  } catch {
    return 0;
  }
};

// Start a background sync loop
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    syncAttendanceQueue();
  });

  setInterval(() => {
    if (navigator.onLine) {
      syncAttendanceQueue();
    }
  }, 1000 * 60 * 5); // every 5 minutes
}
