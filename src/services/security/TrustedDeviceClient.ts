import type { User as FirebaseUser } from "firebase/auth";
import { reauthenticateWithPopup, reauthenticateWithCredential, EmailAuthProvider } from "firebase/auth";
import { googleProvider } from "../../lib/firebase";
import { CSRFService } from "./CSRFService";

/**
 * FINOPS ERP — FTDS GATE 25C-3: Trusted Devices & Kiosks Frontend Client
 *
 * - Uses `credentials: "include"` so HttpOnly `finops_auth_sid`, `finops_device_token`,
 *   and `finops_kiosk_token` cookies are managed strictly by the browser/server.
 * - NEVER stores any device or kiosk secret in `localStorage` or `sessionStorage`.
 * - Deduplicates automatic `register()` calls per UID to avoid redundant requests.
 * - Reauthentication always goes through Firebase Auth (`reauthenticateWithPopup` /
 *   `reauthenticateWithCredential`) + `getIdToken(true)` — never fakes timestamps.
 */

export type ClientDeviceStatus = "PENDING" | "APPROVED" | "REJECTED" | "REVOKED";
export type ClientDeviceScope = "PERSONAL_ONLY" | "OPERATIONAL";

export interface ClientDeviceBinding {
  bindingId: string;
  business_id: string;
  uid: string;
  deviceId: string;
  branchId: string | null;
  label: string;
  status: ClientDeviceStatus;
  scope: ClientDeviceScope;
  bootstrap: boolean;
  requestedAt: string;
  decidedByUid: string | null;
  decidedByRole: string | null;
  decidedAt: string | null;
  rejectReason: string | null;
  version: number;
}

export type ClientDelegationPermission =
  | "LIST_PENDING"
  | "APPROVE_DEVICE"
  | "REJECT_DEVICE"
  | "REVOKE_DEVICE";

export interface ClientDelegationSummary {
  id: string;
  business_id: string;
  delegateUid: string;
  grantedByUid: string;
  grantedAt: string;
  startsAt?: string;
  expiresAt: string;
  branchId?: string | null;
  permissions?: ClientDelegationPermission[];
  status: "ACTIVE" | "REVOKED";
  effectiveStatus: "ACTIVE" | "SCHEDULED" | "EXPIRED" | "REVOKED";
  revokedAt?: string | null;
  revokedByUid?: string | null;
  revokeReason?: string | null;
}

export interface ClientGovernanceEvent {
  id: string;
  timestamp: string;
  action: string;
  actorId: string;
  actorRole: string;
  business_id: string;
  branch_id: string | null;
  targetId: string;
  reason: string | null;
  outcome: "SUCCESS" | "DENIED";
  correlationId: string | null;
  details: string;
}

export interface ClientKioskSummary {
  kioskId: string;
  business_id: string;
  branch_id: string;
  label: string;
  status: "ACTIVE" | "REVOKED";
  enrolledByUid: string;
  enrolledByRole: string;
  enrolledAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface ApiResult<T> {
  ok: boolean;
  httpStatus: number;
  code?: string;
  message?: string;
  data?: T;
}

export interface DeviceStatusDisplay {
  tone: "emerald" | "amber" | "sky" | "rose" | "slate";
  label: string;
  detail: string;
}

export function describeDeviceBindingStatus(
  binding: Pick<ClientDeviceBinding, "status" | "scope"> | null | undefined
): DeviceStatusDisplay {
  if (!binding) {
    return {
      tone: "slate",
      label: "Appareil non enregistré",
      detail: "Cet appareil n'a pas encore été associé à votre compte."
    };
  }
  if (binding.status === "REVOKED") {
    return {
      tone: "rose",
      label: "Appareil révoqué",
      detail: "Cet appareil ne peut plus effectuer d'opérations d'entreprise."
    };
  }
  if (binding.status === "REJECTED") {
    return {
      tone: "rose",
      label: "Demande refusée",
      detail: "L'approbateur a refusé l'accès opérationnel pour cet appareil."
    };
  }
  if (binding.status === "PENDING") {
    return {
      tone: "amber",
      label: "En attente d'approbation",
      detail: "Consultations personnelles autorisées. Les opérations d'entreprise attendent validation."
    };
  }
  if (binding.status === "APPROVED" && binding.scope === "PERSONAL_ONLY") {
    return {
      tone: "sky",
      label: "Consultation personnelle uniquement",
      detail: "Vous pouvez consulter vos données personnelles, sans opération d'entreprise."
    };
  }
  return {
    tone: "emerald",
    label: "Appareil opérationnel approuvé",
    detail: "Cet appareil est autorisé pour les opérations correspondant à votre rôle."
  };
}

function buildDefaultDeviceLabel(): string {
  if (typeof navigator === "undefined") return "Navigateur Web";
  const ua = navigator.userAgent || "";
  if (ua.includes("Windows")) return "Navigateur Windows";
  if (ua.includes("Mac OS")) return "Navigateur macOS";
  if (ua.includes("Android")) return "Mobile Android";
  if (ua.includes("iPhone") || ua.includes("iPad")) return "Appareil iOS";
  if (ua.includes("Linux")) return "Navigateur Linux";
  return "Navigateur Web";
}

function isAutomatedTestEnv(): boolean {
  try {
    return typeof process !== "undefined" && Boolean(process.env?.VITEST || process.env?.NODE_ENV === "test");
  } catch {
    return false;
  }
}

class TrustedDeviceClientImpl {
  private inFlightRegister: { uid: string; promise: Promise<ApiResult<{ binding: ClientDeviceBinding; reusedDevice: boolean; bootstrapped: boolean }>> } | null = null;
  private registeredUid: string | null = null;

  public resetLocalState(): void {
    this.inFlightRegister = null;
    this.registeredUid = null;
  }

  private async request<T>(
    user: FirebaseUser,
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Record<string, any>,
    forceRefreshToken = false
  ): Promise<ApiResult<T>> {
    try {
      const idToken = await user.getIdToken(forceRefreshToken);
      const headers: Record<string, string> = {
        Accept: "application/json",
        Authorization: `Bearer ${idToken}`,
        "X-Requested-With": "XMLHttpRequest"
      };
      if (method !== "GET") {
        const csrfToken = await CSRFService.ensureCsrfToken();
        if (csrfToken) {
          headers["X-CSRF-Token"] = csrfToken;
        }
      }
      if (method !== "GET" && method !== "DELETE") {
        headers["Content-Type"] = "application/json";
      }

      const res = await fetch(path, {
        method,
        credentials: "include",
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      const rotatedCsrf = res.headers?.get?.("x-csrf-token");
      if (rotatedCsrf) CSRFService.setCsrfToken(rotatedCsrf);
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          httpStatus: res.status,
          code: json?.code || json?.error || `HTTP_${res.status}`,
          message: json?.message || "Requête refusée par le serveur."
        };
      }
      return { ok: true, httpStatus: res.status, data: json as T };
    } catch (err: any) {
      return {
        ok: false,
        httpStatus: 0,
        code: "NETWORK_ERROR",
        message: err?.message || "Erreur réseau lors de la communication avec le serveur."
      };
    }
  }

  /**
   * Performs genuine Firebase reauthentication and refreshes the server ID token
   * so `decodedToken.auth_time` reflects the fresh verification timestamp.
   */
  public async reauthenticateFresh(
    user: FirebaseUser,
    passwordForEmailAccount?: string
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    try {
      const providerIds = (user.providerData || []).map((p) => p.providerId);
      if (passwordForEmailAccount && user.email) {
        const cred = EmailAuthProvider.credential(user.email, passwordForEmailAccount);
        await reauthenticateWithCredential(user, cred);
      } else if (providerIds.includes("google.com")) {
        await reauthenticateWithPopup(user, googleProvider);
      } else {
        return {
          ok: false,
          code: "PASSWORD_REAUTH_REQUIRED",
          message: "Saisissez votre mot de passe pour confirmer votre identité."
        };
      }
      await user.getIdToken(true);
      return { ok: true };
    } catch (err: any) {
      return {
        ok: false,
        code: err?.code || "REAUTH_FAILED",
        message: err?.message || "Échec de la réauthentification Firebase."
      };
    }
  }

  public async register(
    user: FirebaseUser,
    options?: {
      label?: string;
      scope?: ClientDeviceScope;
      bootstrapOwnerDevice?: boolean;
      force?: boolean;
      forceRefreshToken?: boolean;
    }
  ): Promise<ApiResult<{ binding: ClientDeviceBinding; reusedDevice: boolean; bootstrapped: boolean }>> {
    if (!user?.uid) {
      return { ok: false, httpStatus: 401, code: "UNAUTHORIZED", message: "Authentification requise." };
    }

    if (isAutomatedTestEnv() && !options?.force) {
      return { ok: false, httpStatus: 0, code: "TEST_ENV_SKIPPED" };
    }

    const isAuto = !options?.force && !options?.bootstrapOwnerDevice;
    if (isAuto && this.registeredUid === user.uid) {
      return { ok: false, httpStatus: 200, code: "ALREADY_REGISTERED" };
    }
    if (isAuto && this.inFlightRegister && this.inFlightRegister.uid === user.uid) {
      return this.inFlightRegister.promise;
    }

    const promise = this.request<{ binding: ClientDeviceBinding; reusedDevice: boolean; bootstrapped: boolean }>(
      user,
      "POST",
      "/api/security/devices/register",
      {
        label: options?.label || buildDefaultDeviceLabel(),
        scope: options?.scope || "OPERATIONAL",
        bootstrapOwnerDevice: options?.bootstrapOwnerDevice === true
      },
      options?.forceRefreshToken === true
    ).then((res) => {
      if (res.ok) this.registeredUid = user.uid;
      if (this.inFlightRegister?.uid === user.uid) this.inFlightRegister = null;
      return res;
    });

    if (isAuto) {
      this.inFlightRegister = { uid: user.uid, promise };
    }
    return promise;
  }

  public listMine(user: FirebaseUser) {
    return this.request<{ devices: ClientDeviceBinding[] }>(user, "GET", "/api/security/devices/mine");
  }

  public listPending(user: FirebaseUser, businessId?: string) {
    const qs = businessId ? `?businessId=${encodeURIComponent(businessId)}` : "";
    return this.request<{ devices: ClientDeviceBinding[] }>(user, "GET", `/api/security/devices/pending${qs}`);
  }

  public approve(user: FirebaseUser, bindingId: string, scope: ClientDeviceScope = "OPERATIONAL") {
    return this.request<{ binding: ClientDeviceBinding }>(
      user,
      "POST",
      `/api/security/devices/${encodeURIComponent(bindingId)}/approve`,
      { scope },
      true
    );
  }

  public reject(user: FirebaseUser, bindingId: string, reason?: string) {
    return this.request<{ binding: ClientDeviceBinding }>(
      user,
      "POST",
      `/api/security/devices/${encodeURIComponent(bindingId)}/reject`,
      { reason },
      true
    );
  }

  public revoke(user: FirebaseUser, bindingId: string, reason?: string) {
    return this.request<{ binding: ClientDeviceBinding }>(
      user,
      "POST",
      `/api/security/devices/${encodeURIComponent(bindingId)}/revoke`,
      { reason },
      true
    );
  }

  public enrollKiosk(user: FirebaseUser, input: { branchId: string; label: string; businessId?: string }) {
    return this.request<{ kiosk: ClientKioskSummary; kioskSecret: string }>(
      user,
      "POST",
      "/api/security/kiosks/enroll",
      { ...input, issueCookie: true },
      true
    );
  }

  public listKiosks(user: FirebaseUser, businessId?: string) {
    const qs = businessId ? `?businessId=${encodeURIComponent(businessId)}` : "";
    return this.request<{ kiosks: ClientKioskSummary[] }>(user, "GET", `/api/security/kiosks${qs}`);
  }

  public revokeKiosk(user: FirebaseUser, kioskId: string, reason?: string) {
    return this.request<{ kiosk: ClientKioskSummary }>(
      user,
      "POST",
      `/api/security/kiosks/${encodeURIComponent(kioskId)}/revoke`,
      reason ? { reason } : {},
      true
    );
  }

  public revokePhysicalDevice(user: FirebaseUser, deviceId: string, reason?: string) {
    return this.request<{ deviceId: string; revokedBindings: number; physicalRevoked: boolean }>(
      user,
      "POST",
      `/api/security/devices/physical/${encodeURIComponent(deviceId)}/revoke`,
      reason ? { reason } : {},
      true
    );
  }

  public listDelegations(user: FirebaseUser, businessId?: string) {
    const qs = businessId ? `?businessId=${encodeURIComponent(businessId)}` : "";
    return this.request<{ delegations: ClientDelegationSummary[] }>(
      user,
      "GET",
      `/api/security/devices/delegations${qs}`
    );
  }

  public grantDelegation(
    user: FirebaseUser,
    input: {
      delegateUid: string;
      expiresAt: string;
      startsAt?: string;
      branchId?: string | null;
      permissions?: ClientDelegationPermission[];
      businessId?: string;
    }
  ) {
    return this.request<{ delegation: ClientDelegationSummary }>(
      user,
      "POST",
      "/api/security/devices/delegations",
      input,
      true
    );
  }

  public revokeDelegation(
    user: FirebaseUser,
    delegateUid: string,
    options?: { businessId?: string; reason?: string }
  ) {
    const qs = options?.businessId ? `?businessId=${encodeURIComponent(options.businessId)}` : "";
    return this.request<{ delegation: ClientDelegationSummary }>(
      user,
      "DELETE",
      `/api/security/devices/delegations/${encodeURIComponent(delegateUid)}${qs}`,
      options?.reason ? { reason: options.reason } : undefined,
      true
    );
  }

  public listGovernanceHistory(user: FirebaseUser, businessId?: string, limit = 50) {
    const params = new URLSearchParams();
    if (businessId) params.set("businessId", businessId);
    params.set("limit", String(limit));
    return this.request<{ events: ClientGovernanceEvent[] }>(
      user,
      "GET",
      `/api/security/devices/history?${params.toString()}`
    );
  }

  public getCurrentKioskStatus(user: FirebaseUser, branchId?: string) {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : "";
    return this.request<{
      enrolled: boolean;
      kiosk?: ClientKioskSummary;
      code?: string;
      message?: string;
    }>(user, "GET", `/api/security/kiosks/current${qs}`);
  }
}

export const TrustedDeviceClient = new TrustedDeviceClientImpl();
