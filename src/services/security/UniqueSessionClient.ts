import type { User as FirebaseUser } from "firebase/auth";
import { CSRFService } from "./CSRFService";

/**
 * FINOPS ERP — FTDS GATE 25B-1: Frontend Unique Session Client
 *
 * - Never sends `X-Client-Session-Id` as proof of session ownership.
 * - Uses `credentials: "include"` so the browser sends the server-issued HttpOnly
 *   `finops_auth_sid` cookie consistently across all tabs of the same browser.
 * - `deviceId` stored in `localStorage` is purely provisional/informational (NOT trusted
 *   as cryptographic proof before Gate 25C).
 * - Deduplicates concurrent claim calls per UID (prevents React StrictMode / rerender races).
 */

export type UniqueSessionClientStatus =
  | "IDLE"
  | "CLAIMING"
  | "ACTIVE"
  | "CONFLICT"
  | "EXPIRED"
  | "UNAVAILABLE";

export interface UniqueSessionClientResult {
  status: "ACTIVE" | "CONFLICT" | "UNAVAILABLE";
  code?: string;
  message?: string;
  action?: "CREATED" | "REUSED" | "EXPIRED_AND_CREATED";
  expiresAt?: string;
}

const PROVISIONAL_DEVICE_LABEL_KEY = "finops_ftds_device_label_v1";
const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000; // 5 min bounded heartbeat
const RELEASE_TIMEOUT_MS = 4000;

function getProvisionalDeviceLabel(): string {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const existing = window.localStorage.getItem(PROVISIONAL_DEVICE_LABEL_KEY);
      if (existing) return existing;
      const generated =
        typeof window.crypto?.randomUUID === "function"
          ? `dev_${window.crypto.randomUUID()}`
          : `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      window.localStorage.setItem(PROVISIONAL_DEVICE_LABEL_KEY, generated);
      return generated;
    }
  } catch {
    // Non-fatal if storage is blocked
  }
  return "dev_ephemeral";
}

function isAutomatedTestEnv(): boolean {
  try {
    return typeof process !== "undefined" && Boolean(process.env?.VITEST || process.env?.NODE_ENV === "test");
  } catch {
    return false;
  }
}

class UniqueSessionClientImpl {
  private inFlightClaim: { uid: string; promise: Promise<UniqueSessionClientResult> } | null = null;
  private claimedUid: string | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatUid: string | null = null;

  public resetLocalState(): void {
    this.stopHeartbeat();
    this.claimedUid = null;
    this.inFlightClaim = null;
  }

  public async claim(
    user: FirebaseUser,
    options?: { force?: boolean }
  ): Promise<UniqueSessionClientResult> {
    if (!user?.uid) {
      return { status: "UNAVAILABLE", code: "AUTH_REQUIRED", message: "Authentification requise." };
    }

    if (isAutomatedTestEnv() && !options?.force) {
      return { status: "ACTIVE", action: "REUSED" };
    }

    if (!options?.force && this.claimedUid === user.uid) {
      return { status: "ACTIVE", action: "REUSED" };
    }

    if (!options?.force && this.inFlightClaim && this.inFlightClaim.uid === user.uid) {
      return this.inFlightClaim.promise;
    }

    const promise = (async (): Promise<UniqueSessionClientResult> => {
      try {
        const idToken = await user.getIdToken();
        const response = await fetch("/api/security/session/claim", {
          method: "POST",
          credentials: "include",
          headers: {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": `Bearer ${idToken}`,
            "X-Requested-With": "XMLHttpRequest",
            "X-CSRF-Token": CSRFService.getCsrfToken()
          },
          body: JSON.stringify({
            deviceId: getProvisionalDeviceLabel()
          })
        });

        const rotatedCsrf = response.headers.get("x-csrf-token");
        if (rotatedCsrf) CSRFService.setCsrfToken(rotatedCsrf);

        const payload: any = await response.json().catch(() => null);

        if (response.ok && payload?.success) {
          this.claimedUid = user.uid;
          return {
            status: "ACTIVE",
            action: payload.action,
            expiresAt: payload.session?.expiresAt
          };
        }

        if (response.status === 409) {
          this.claimedUid = null;
          return {
            status: "CONFLICT",
            code: payload?.code || "SESSION_ALREADY_ACTIVE",
            message:
              payload?.message ||
              "Une session est déjà active sur un autre appareil ou navigateur. Déconnectez-vous depuis cet appareil ou attendez son expiration automatique."
          };
        }

        this.claimedUid = null;
        return {
          status: "UNAVAILABLE",
          code: payload?.code || `HTTP_${response.status}`,
          message:
            payload?.message ||
            "Impossible de valider votre session unique pour le moment. Veuillez réessayer."
        };
      } catch {
        this.claimedUid = null;
        return {
          status: "UNAVAILABLE",
          code: "NETWORK_UNAVAILABLE",
          message:
            "Connexion au serveur impossible pour valider la session unique. Vérifiez votre réseau et réessayez."
        };
      } finally {
        if (this.inFlightClaim?.uid === user.uid) {
          this.inFlightClaim = null;
        }
      }
    })();

    this.inFlightClaim = { uid: user.uid, promise };
    return promise;
  }

  public async release(user: FirebaseUser | null): Promise<{ released: boolean }> {
    this.stopHeartbeat();
    const targetUid = user?.uid || null;
    if (targetUid && this.claimedUid === targetUid) {
      this.claimedUid = null;
    } else if (!targetUid) {
      this.claimedUid = null;
    }
    this.inFlightClaim = null;

    if (!user?.uid || isAutomatedTestEnv()) {
      return { released: false };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELEASE_TIMEOUT_MS);
    try {
      const idToken = await user.getIdToken();
      const response = await fetch("/api/security/session/release", {
        method: "POST",
        credentials: "include",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
          "Authorization": `Bearer ${idToken}`,
          "X-Requested-With": "XMLHttpRequest",
          "X-CSRF-Token": CSRFService.getCsrfToken()
        },
        body: "{}",
        signal: controller.signal
      });
      const payload: any = await response.json().catch(() => null);
      return { released: Boolean(response.ok && payload?.released) };
    } catch {
      // Offline / network failure during logout must never trap the user signed in.
      // Server-side idle expiry recovers the abandoned session automatically.
      console.warn("[UniqueSessionClient] Best-effort release skipped (network unavailable).");
      return { released: false };
    } finally {
      clearTimeout(timer);
    }
  }

  public startHeartbeat(
    user: FirebaseUser,
    onSessionInvalid?: (code: string, message: string) => void
  ): void {
    if (isAutomatedTestEnv()) return;
    if (this.heartbeatUid === user.uid && this.heartbeatTimer) return;
    this.stopHeartbeat();
    this.heartbeatUid = user.uid;

    this.heartbeatTimer = setInterval(async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      if (!user?.uid) {
        this.stopHeartbeat();
        return;
      }
      try {
        const idToken = await user.getIdToken();
        const response = await fetch("/api/security/session/heartbeat", {
          method: "POST",
          credentials: "include",
          headers: {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": `Bearer ${idToken}`,
            "X-Requested-With": "XMLHttpRequest",
            "X-CSRF-Token": CSRFService.getCsrfToken()
          },
          body: "{}"
        });
        if (response.status === 401) {
          const payload: any = await response.json().catch(() => null);
          this.claimedUid = null;
          this.stopHeartbeat();
          onSessionInvalid?.(
            payload?.code || "SESSION_EXPIRED",
            payload?.message || "Votre session a expiré. Veuillez vous reconnecter."
          );
        }
      } catch {
        // Transient network hiccup: keep session alive locally until next heartbeat or expiry
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  public stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatUid = null;
  }
}

export const UniqueSessionClient = new UniqueSessionClientImpl();
