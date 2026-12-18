import { useState, useEffect } from "react";
import { auth, db } from "../../../lib/firebase";
import { onAuthStateChanged } from "firebase/auth";
import { collection, query, limit, orderBy, onSnapshot } from "firebase/firestore";
import { ForensicLog } from "../../../types";
import { isFirestoreQuotaExhausted, isQuotaExceededError, markFirestoreQuotaExceeded } from "../../../utils/resilientFirestore";
import { isAuthorizedSuperAdminSession } from "./useTenantManagement";
import { useIdentity } from "../../../modules/identity/IdentityContext";

export interface SystemMetrics {
  cpuUsage: number;
  memoryUsage: number;
  dbLatencyMs: number;
  activeSessions: number;
  uptimeSeconds: number;
  status: "HEALTHY" | "DEGRADED" | "DOWN";
}

export function useSystemHealth() {
  const { identity, loading: identityLoading } = useIdentity();
  const [authUid, setAuthUid] = useState<string | null>(() => auth.currentUser?.uid || null);
  const [metrics, setMetrics] = useState<SystemMetrics>({
    cpuUsage: 18,
    memoryUsage: 42,
    dbLatencyMs: 34,
    activeSessions: 12,
    uptimeSeconds: 864200,
    status: "HEALTHY",
  });

  const [auditLogs, setAuditLogs] = useState<ForensicLog[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(true);

  useEffect(() => {
    const unsubAuth = onAuthStateChanged(auth, (fbUser) => {
      setAuthUid(fbUser?.uid || null);
    });
    return () => unsubAuth();
  }, []);

  const canQueryGlobalForensics = isAuthorizedSuperAdminSession(
    authUid,
    identity?.role || null,
    identity?.user_uid || null,
    identityLoading
  );

  // Pulse metrics to simulate live server telemetry
  useEffect(() => {
    const interval = setInterval(() => {
      setMetrics((prev) => ({
        ...prev,
        cpuUsage: Math.min(100, Math.max(10, Math.round(prev.cpuUsage + (Math.random() * 6 - 3)))),
        memoryUsage: Math.min(100, Math.max(30, Math.round(prev.memoryUsage + (Math.random() * 4 - 2)))),
        dbLatencyMs: Math.min(200, Math.max(15, Math.round(prev.dbLatencyMs + (Math.random() * 10 - 5)))),
        uptimeSeconds: prev.uptimeSeconds + 5,
      }));
    }, 5000);

    return () => clearInterval(interval);
  }, []);

  // Listen to recent forensic logs (bounded, quota-guarded, and strictly gated on SUPER_ADMIN)
  useEffect(() => {
    if (!canQueryGlobalForensics || isFirestoreQuotaExhausted()) {
      setAuditLogs([]);
      setLoadingAudit(false);
      return;
    }
    try {
      const q = query(collection(db, "forensic_logs"), orderBy("timestamp", "desc"), limit(50));
      const unsub = onSnapshot(
        q,
        (snapshot) => {
          const logs: ForensicLog[] = snapshot.docs.map((docSnap) => ({
            id: docSnap.id,
            ...docSnap.data(),
          } as ForensicLog));
          setAuditLogs(logs);
          setLoadingAudit(false);
        },
        (err) => {
          if (isQuotaExceededError(err)) markFirestoreQuotaExceeded();
          console.warn("Forensic logs listener fallback:", err);
          setLoadingAudit(false);
        }
      );

      return () => unsub();
    } catch (e) {
      setLoadingAudit(false);
    }
  }, [canQueryGlobalForensics]);

  return {
    metrics,
    auditLogs,
    loadingAudit,
  };
}
