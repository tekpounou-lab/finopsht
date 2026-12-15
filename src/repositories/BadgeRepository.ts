import { auth, db } from "../lib/firebase";
import { collection, query, where, getDocs } from "firebase/firestore";
import { EmployeeBadge } from "../types";
import { EventBus } from "../modules/runtime/EventBus";

export type BadgeEffectiveStatus = "ACTIVE" | "PENDING" | "REVOKED" | "EXPIRED" | "NONE";

export interface ExtendedEmployeeBadge extends EmployeeBadge {
  type: "QR" | "NFC";
  tokenHash: string;
  qrPayloadHash?: string;
  nonce?: string;
  signatureAlgorithm?: "HMAC-SHA256" | "LEGACY";
  firebase_uid?: string;
  employee_uid?: string;
  employee_email?: string;
  status: "PENDING" | "ACTIVE" | "SUSPENDED" | "REVOKED";
  createdAt: string;
  expiresAt: string;
  generatedBy: string;
  activatedAt?: string | null;
  activatedBy?: string | null;
  revokedAt?: string | null;
  revokedBy?: string | null;
  revocationReason?: string;
  updatedAt?: string;
  lastUsedAt: string | null;
  securityVersion: number;
  hardwareId?: string;
  serialNumber?: string;
}

export const BadgeRepository = {
  /**
   * Fetches the active (non-revoked, non-expired) badge for a specific employee.
   */
  async getBadgeByEmployee(
    employeeId: string,
    businessId?: string
  ): Promise<ExtendedEmployeeBadge | null> {
    if (!employeeId) return null;

    if (db) {
      try {
        const constraints = [
          where("employeeId", "==", employeeId),
          where("status", "==", "ACTIVE"),
          ...(businessId ? [where("business_id", "==", businessId)] : [])
        ];
        const q = query(collection(db, "employee_badges"), ...constraints);
        const snap = await getDocs(q);
        if (!snap.empty) {
          const activeBadge = snap.docs
            .map((d) => ({ id: d.id, ...d.data() } as ExtendedEmployeeBadge))
            .find((b) => {
              if (String(b.status || "").toUpperCase() !== "ACTIVE") return false;
              if (b.expiresAt && new Date(b.expiresAt).getTime() < Date.now()) return false;
              return true;
            });
          if (activeBadge) return activeBadge;
        }
      } catch (e) {
        console.error("[BadgeRepository] Firestore lookup error:", e);
      }
    }

    const currentUser = auth?.currentUser;
    if (currentUser && typeof fetch === "function") {
      try {
        const token = await currentUser.getIdToken();
        const qs = businessId ? `?businessId=${encodeURIComponent(businessId)}` : "";
        const res = await fetch(
          `/api/staff/badges/employee/${encodeURIComponent(employeeId)}${qs}`,
          {
            method: "GET",
            credentials: "include",
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${token}`
            }
          }
        );
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          return (data.badge as ExtendedEmployeeBadge) || null;
        }
      } catch (e) {
        console.error("[BadgeRepository] Backend lookup error:", e);
      }
    }

    return null;
  },

  /**
   * Fetches active badge plus latest badge lifecycle status (ACTIVE / PENDING / REVOKED / EXPIRED / NONE)
   * via the backend API for accurate employee UI rendering.
   */
  async getBadgeStatusByEmployee(
    employeeId: string,
    businessId?: string
  ): Promise<{
    badge: ExtendedEmployeeBadge | null;
    latestBadge: ExtendedEmployeeBadge | null;
    effectiveStatus: "ACTIVE" | "PENDING" | "REVOKED" | "EXPIRED" | "NONE";
  }> {
    if (!employeeId) {
      return { badge: null, latestBadge: null, effectiveStatus: "NONE" };
    }
    const currentUser = auth?.currentUser;
    if (currentUser && typeof fetch === "function") {
      try {
        const token = await currentUser.getIdToken();
        const qs = businessId ? `?businessId=${encodeURIComponent(businessId)}` : "";
        const res = await fetch(
          `/api/staff/badges/employee/${encodeURIComponent(employeeId)}${qs}`,
          {
            method: "GET",
            credentials: "include",
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${token}`
            }
          }
        );
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          return {
            badge: (data.badge as ExtendedEmployeeBadge) || null,
            latestBadge: (data.latestBadge as ExtendedEmployeeBadge) || (data.badge as ExtendedEmployeeBadge) || null,
            effectiveStatus: data.effectiveStatus || (data.badge ? "ACTIVE" : "NONE")
          };
        }
      } catch (e) {
        console.error("[BadgeRepository] Backend status lookup error:", e);
      }
    }
    const fallback = await this.getBadgeByEmployee(employeeId, businessId);
    return {
      badge: fallback,
      latestBadge: fallback,
      effectiveStatus: fallback ? "ACTIVE" : "NONE"
    };
  },

  /**
   * Generates or regenerates an Employee Badge (QR/NFC) via the atomic backend API.
   * Zero direct Client SDK writes; backend enforces RBAC, branch scope, and unique ACTIVE badge.
   */
  async generateBadge(params: {
    employeeId: string;
    businessId: string;
    branchId: string;
    departmentId: string;
    role: string;
    type: "QR" | "NFC";
    actor: { id: string; name: string; role: string };
    forceRegenerate?: boolean;
    initialStatus?: "PENDING" | "ACTIVE";
    hardwareId?: string;
    serialNumber?: string;
  }): Promise<ExtendedEmployeeBadge> {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error("Authentification requise pour générer un badge employé.");
    }

    const token = await currentUser.getIdToken();
    const idempotencyKey = `bdg_gen_${params.businessId}_${params.employeeId}_${params.forceRegenerate ? "rot" : "get"}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const response = await fetch("/api/staff/badges/generate", {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Idempotency-Key": idempotencyKey
      },
      body: JSON.stringify({
        employeeId: params.employeeId,
        businessId: params.businessId,
        branchId: params.branchId,
        departmentId: params.departmentId,
        role: params.role,
        type: params.type,
        forceRegenerate: Boolean(params.forceRegenerate),
        ...(params.initialStatus ? { initialStatus: params.initialStatus } : {}),
        ...(params.hardwareId ? { hardwareId: params.hardwareId } : {}),
        ...(params.serialNumber ? { serialNumber: params.serialNumber } : {})
      })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.badge) {
      const err: any = new Error(
        data?.message || `Échec de la génération du badge (${response.status})`
      );
      err.code = data?.code || "BADGE_GENERATION_FAILED";
      throw err;
    }

    const badge = data.badge as ExtendedEmployeeBadge;
    EventBus.publish(
      EventBus.createEvent({
        correlationId: `badge_gen_${badge.id}`,
        actorId: params.actor.id,
        businessId: params.businessId,
        module: "WORKFORCE",
        aggregate: "BADGE",
        type: "BadgeAssigned",
        payload: badge
      })
    );

    return badge;
  },

  /**
   * Activates a PENDING badge atomically via the backend API (PENDING -> ACTIVE).
   * Revoked badges cannot be re-activated.
   */
  async activateBadge(
    badgeId: string,
    actor: { id: string; name: string; role: string },
    businessId?: string
  ): Promise<ExtendedEmployeeBadge> {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error("Authentification requise pour activer un badge.");
    }

    const token = await currentUser.getIdToken();
    const response = await fetch(`/api/staff/badges/${encodeURIComponent(badgeId)}/activate`, {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Idempotency-Key": `bdg_act_${badgeId}_${Date.now()}`
      },
      body: JSON.stringify({
        ...(businessId ? { businessId } : {})
      })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.badge) {
      const err: any = new Error(
        data?.message || `Échec de l'activation du badge (${response.status})`
      );
      err.code = data?.code || "BADGE_ACTIVATION_FAILED";
      throw err;
    }

    const activated = data.badge as ExtendedEmployeeBadge;
    EventBus.publish(
      EventBus.createEvent({
        correlationId: `badge_activate_${badgeId}`,
        actorId: actor.id,
        businessId: businessId || activated.business_id || "",
        module: "WORKFORCE",
        aggregate: "BADGE",
        type: "BadgeAssigned",
        payload: activated
      })
    );

    return activated;
  },

  /**
   * Revokes a badge immediately via the backend API.
   */
  async revokeBadge(
    badgeId: string,
    actor: { id: string; name: string; role: string },
    businessId?: string,
    reason?: string
  ): Promise<void> {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error("Authentification requise pour révoquer un badge.");
    }

    const token = await currentUser.getIdToken();
    const response = await fetch(`/api/staff/badges/${encodeURIComponent(badgeId)}/revoke`, {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Idempotency-Key": `bdg_rev_${badgeId}_${Date.now()}`
      },
      body: JSON.stringify({
        ...(businessId ? { businessId } : {}),
        ...(reason ? { reason } : {})
      })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err: any = new Error(
        data?.message || `Échec de la révocation du badge (${response.status})`
      );
      err.code = data?.code || "BADGE_REVOKE_FAILED";
      throw err;
    }

    const revoked = data.badge as ExtendedEmployeeBadge | undefined;
    EventBus.publish(
      EventBus.createEvent({
        correlationId: `badge_revoke_${badgeId}`,
        actorId: actor.id,
        businessId: businessId || revoked?.business_id || "",
        module: "WORKFORCE",
        aggregate: "BADGE",
        type: "BadgeRevoked",
        payload: { badgeId, employeeId: revoked?.employeeId || "" }
      })
    );
  }
};
