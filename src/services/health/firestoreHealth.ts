import { db, auth } from "../../lib/firebase";
import { onSnapshotsInSync, doc, getDoc } from "firebase/firestore";
import { isFirestoreQuotaExhausted, isQuotaExceededError, markFirestoreQuotaExceeded } from "../../utils/resilientFirestore";

export interface FirestoreHealthState {
  status: "CONNECTED" | "DISCONNECTED";
  listeners: number;
  reconnects: number;
  failedStreams: number;
  latency: number; // in ms
}

let healthState: FirestoreHealthState = {
  status: "CONNECTED",
  listeners: 0,
  reconnects: 0,
  failedStreams: 0,
  latency: 50,
};

const listenersCallbacks = new Set<(state: FirestoreHealthState) => void>();

export function getFirestoreHealth(): FirestoreHealthState {
  return { ...healthState };
}

export function subscribeToFirestoreHealth(cb: (state: FirestoreHealthState) => void): () => void {
  listenersCallbacks.add(cb);
  cb({ ...healthState });
  return () => {
    listenersCallbacks.delete(cb);
  };
}

function notifyCallbacks() {
  listenersCallbacks.forEach((cb) => cb({ ...healthState }));
}

export function updateHealthListeners(count: number) {
  healthState.listeners = count;
  notifyCallbacks();
}

export function incrementReconnects() {
  healthState.reconnects++;
  notifyCallbacks();
}

export function incrementFailedStreams() {
  healthState.failedStreams++;
  notifyCallbacks();
}

// On-demand latency check with strict quota, auth, tab visibility, and 5-minute cooldown protection.
// Background 30-second heartbeat polling was removed to eliminate 2,880 unnecessary reads/day/tab.
const MIN_LATENCY_CHECK_INTERVAL_MS = 5 * 60 * 1000;
let isChecking = false;
let lastLatencyCheckAt = 0;

export async function checkFirestoreLatency(force = false) {
  if (isChecking || (typeof navigator !== "undefined" && !navigator.onLine)) return;
  if (isFirestoreQuotaExhausted()) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (!auth?.currentUser) return;

  const now = Date.now();
  if (!force && now - lastLatencyCheckAt < MIN_LATENCY_CHECK_INTERVAL_MS) return;

  isChecking = true;
  lastLatencyCheckAt = now;
  const start = performance.now();
  try {
    const testRef = doc(db, "_health_heartbeat_", "ping");
    const getDocPromise = getDoc(testRef).catch((err) => {
      if (isQuotaExceededError(err)) {
        markFirestoreQuotaExceeded();
      }
      return null;
    });
    const timeoutPromise = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), 8000)
    );

    const snap = await Promise.race([getDocPromise, timeoutPromise]);
    const end = performance.now();

    if (snap && typeof snap.exists === "function") {
      const oldStatus = healthState.status;
      healthState.status = "CONNECTED";
      healthState.latency = Math.round(end - start);

      if (oldStatus === "DISCONNECTED") {
        healthState.reconnects++;
      }
    } else {
      healthState.status = "DISCONNECTED";
      healthState.failedStreams++;
    }
  } catch (error) {
    if (isQuotaExceededError(error)) {
      markFirestoreQuotaExceeded();
    }
    healthState.status = "DISCONNECTED";
    healthState.failedStreams++;
  } finally {
    isChecking = false;
    notifyCallbacks();
  }
}

// Zero-read connectivity signals: browser online/offline events + Firestore onSnapshotsInSync
if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    healthState.status = "CONNECTED";
    healthState.reconnects++;
    notifyCallbacks();
  });

  window.addEventListener("offline", () => {
    healthState.status = "DISCONNECTED";
    notifyCallbacks();
  });

  try {
    onSnapshotsInSync(db, () => {
      if (healthState.status === "DISCONNECTED") {
        healthState.status = "CONNECTED";
        healthState.reconnects++;
      }
      notifyCallbacks();
    });
  } catch {
    // Gracefully ignore sync hook error
  }
}
