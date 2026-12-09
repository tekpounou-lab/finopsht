import { auth, db } from "../lib/firebase";
import { collection, query, where, getDocs } from "firebase/firestore";
import { EmployeeBadge } from "../types";
import { EventBus } from "../modules/runtime/EventBus";

export interface ExtendedEmployeeBadge extends EmployeeBadge {
  type: "QR" | "NFC";
  tokenHash: string;
  status: "ACTIVE" | "SUSPENDED" | "REVOKED";
  createdAt: string;
  expiresAt: string;
  generatedBy: string;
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
            .find((b) => String(b.status || "").toUpperCase() === "ACTIVE");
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
            headers: {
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
      headers: {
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
      headers: {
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
