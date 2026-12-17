import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { useRealtimeSubscription, QueryFilter } from "./useRealtimeSubscription";
import { useReadNotifications } from "./useRepositories";
import {
  NotificationRepository,
  mergeReadNotificationIds,
} from "../repositories/NotificationRepository";
import {
  AppNotification,
  CreateNotificationDTO,
  NotificationFilters,
  NotificationType,
  NotificationSeverity,
} from "../types/notifications";
import { Role } from "../types";
import { useIdentity } from "../modules/identity/IdentityContext";
import { toast } from "sonner";

export interface UseNotificationsOptions {
  limitCount?: number;
  initialFilterType?: NotificationType | "ALL";
  initialFilterRead?: boolean | "ALL" | "UNREAD" | "READ";
  initialDatePreset?: "ALL" | "TODAY" | "7_DAYS" | "30_DAYS";
  enabled?: boolean;
}

export type NotificationErrorCategory = "PERMISSION_DENIED" | "NETWORK" | "UNEXPECTED";

export interface NotificationErrorState {
  category: NotificationErrorCategory;
  code: string;
  message: string;
}

export function classifyNotificationError(err: unknown): NotificationErrorState {
  const code = String((err as any)?.code || "").toLowerCase();
  const msg = String((err as any)?.message || "").toLowerCase();

  if (
    code === "permission-denied" ||
    msg.includes("permission-denied") ||
    msg.includes("missing or insufficient permissions") ||
    msg.includes("access denied")
  ) {
    return {
      category: "PERMISSION_DENIED",
      code: code || "permission-denied",
      message: "Accès refusé aux notifications pour votre rôle ou votre session.",
    };
  }

  if (
    code === "unavailable" ||
    code === "deadline-exceeded" ||
    code === "network-request-failed" ||
    msg.includes("network") ||
    msg.includes("offline") ||
    msg.includes("unavailable")
  ) {
    return {
      category: "NETWORK",
      code: code || "unavailable",
      message: "Connexion au serveur de notifications interrompue. Veuillez réessayer.",
    };
  }

  return {
    category: "UNEXPECTED",
    code: code || "unknown",
    message: "Erreur lors du chargement des notifications. Veuillez réessayer.",
  };
}

export function useNotifications(
  explicitBusinessId?: string,
  initialFilters?: NotificationFilters,
  options: UseNotificationsOptions = {}
) {
  const { identity } = useIdentity();

  const currentBusinessId = explicitBusinessId || identity?.business?.id || (identity as any)?.businessId || "";
  const currentRole = String(identity?.role || "UNASSIGNED").toUpperCase() as Role;
  const currentUserId = identity?.user_uid || "";
  const isEnabled = Boolean(currentBusinessId) && Boolean(currentUserId) && (options.enabled ?? true);
  const perStreamLimit = Math.min(options.limitCount || 100, 200);

  // Per-user persistent read state in user_preferences/{uid}.readNotificationIds (Gate 18B Lot B)
  const [persistedReadIds, setPersistedReadIds] = useReadNotifications(isEnabled ? currentUserId : undefined);

  // Local state for dynamic UI filters
  const [filterType, setFilterType] = useState<NotificationType | "ALL">(
    (initialFilters?.type as NotificationType) || options.initialFilterType || "ALL"
  );
  const [filterRead, setFilterRead] = useState<boolean | "ALL" | "UNREAD" | "READ">(
    initialFilters?.read !== undefined ? initialFilters.read : (options.initialFilterRead ?? "ALL")
  );
  const [filterSeverity, setFilterSeverity] = useState<NotificationSeverity | "ALL">(
    (initialFilters?.severity as NotificationSeverity) || "ALL"
  );
  const [datePreset, setDatePreset] = useState<"ALL" | "TODAY" | "7_DAYS" | "30_DAYS">(
    initialFilters?.dateRangePreset || options.initialDatePreset || "ALL"
  );
  const [startDate, setStartDate] = useState<string | undefined>(
    typeof initialFilters?.startDate === "string" ? initialFilters.startDate : undefined
  );
  const [endDate, setEndDate] = useState<string | undefined>(
    typeof initialFilters?.endDate === "string" ? initialFilters.endDate : undefined
  );
  const [searchQuery, setSearchQuery] = useState<string>(initialFilters?.searchQuery || "");

  // 1. Personal direct notifications (strictly rules-aligned: businessId + targetUserId == uid)
  const personalFilters = useMemo<QueryFilter[]>(() => {
    if (!currentBusinessId || !currentUserId) return [];
    return [
      { field: "businessId", operator: "==", value: currentBusinessId },
      { field: "targetUserId", operator: "==", value: currentUserId },
    ];
  }, [currentBusinessId, currentUserId]);

  // 2. Role-targeted notifications (strictly rules-aligned: businessId + targetUserId == "" + target_user_id == "" + targetRoles array-contains role)
  const hasValidRole = Boolean(currentRole && currentRole !== ("UNASSIGNED" as Role));
  const roleFilters = useMemo<QueryFilter[]>(() => {
    if (!currentBusinessId || !hasValidRole) return [];
    return [
      { field: "businessId", operator: "==", value: currentBusinessId },
      { field: "targetUserId", operator: "==", value: "" },
      { field: "target_user_id", operator: "==", value: "" },
      { field: "targetRoles", operator: "array-contains", value: currentRole },
    ];
  }, [currentBusinessId, hasValidRole, currentRole]);

  // 3. Explicit tenant broadcast notifications (strictly rules-aligned: businessId + targetUserId == "" + target_user_id == "" + isBroadcast == true)
  const broadcastFilters = useMemo<QueryFilter[]>(() => {
    if (!currentBusinessId) return [];
    return [
      { field: "businessId", operator: "==", value: currentBusinessId },
      { field: "targetUserId", operator: "==", value: "" },
      { field: "target_user_id", operator: "==", value: "" },
      { field: "isBroadcast", operator: "==", value: true },
    ];
  }, [currentBusinessId]);

  const personalStream = useRealtimeSubscription<any>("notifications", personalFilters, {
    enabled: isEnabled && personalFilters.length > 0,
    businessId: currentBusinessId,
    limitCount: perStreamLimit,
    orderByField: "createdAt",
    orderDirection: "desc",
    keyPrefix: "notif_personal",
    deps: [currentBusinessId, currentUserId],
  });

  const roleStream = useRealtimeSubscription<any>("notifications", roleFilters, {
    enabled: isEnabled && roleFilters.length > 0,
    businessId: currentBusinessId,
    limitCount: perStreamLimit,
    orderByField: "createdAt",
    orderDirection: "desc",
    keyPrefix: "notif_role",
    deps: [currentBusinessId, currentRole],
  });

  const broadcastStream = useRealtimeSubscription<any>("notifications", broadcastFilters, {
    enabled: isEnabled && broadcastFilters.length > 0,
    businessId: currentBusinessId,
    limitCount: perStreamLimit,
    orderByField: "createdAt",
    orderDirection: "desc",
    keyPrefix: "notif_broadcast",
    deps: [currentBusinessId],
  });

  const loading = personalStream.loading || (hasValidRole && roleStream.loading) || broadcastStream.loading;
  const rawError = personalStream.error || roleStream.error || broadcastStream.error || null;
  const error = useMemo<NotificationErrorState | null>(
    () => (rawError ? classifyNotificationError(rawError) : null),
    [rawError]
  );

  const refresh = useCallback(() => {
    personalStream.refresh();
    roleStream.refresh();
    broadcastStream.refresh();
  }, [personalStream.refresh, roleStream.refresh, broadcastStream.refresh]);

  // Preserve last known notifications if a transient error occurs during refresh (Gate 18B Lot F)
  const lastKnownDocsRef = useRef<any[]>([]);
  const mergedRawDocs = useMemo(() => {
    const byId = new Map<string, any>();
    for (const item of [...(personalStream.data || []), ...(roleStream.data || []), ...(broadcastStream.data || [])]) {
      if (item && item.id) {
        byId.set(String(item.id), item);
      }
    }
    const merged = Array.from(byId.values());
    if (merged.length > 0) {
      lastKnownDocsRef.current = merged;
      return merged;
    }
    if (rawError && lastKnownDocsRef.current.length > 0) {
      return lastKnownDocsRef.current;
    }
    return merged;
  }, [personalStream.data, roleStream.data, broadcastStream.data, rawError]);

  // Reset cached docs when switching tenant or user
  useEffect(() => {
    lastKnownDocsRef.current = [];
  }, [currentBusinessId, currentUserId]);

  // Combined filters object for in-memory UI filtering
  const activeFilters: NotificationFilters = useMemo(
    () => ({
      type: filterType,
      read: filterRead,
      severity: filterSeverity,
      dateRangePreset: datePreset,
      startDate,
      endDate,
      searchQuery,
      targetRole: currentRole,
      targetUserId: currentUserId,
    }),
    [filterType, filterRead, filterSeverity, datePreset, startDate, endDate, searchQuery, currentRole, currentUserId]
  );

  // Normalize, apply per-user individual read state, and apply UI filters
  const { notifications, allUserNotifications, unreadCount } = useMemo(() => {
    if (!mergedRawDocs || mergedRawDocs.length === 0) {
      return { notifications: [], allUserNotifications: [], unreadCount: 0 };
    }

    const readSet = new Set(persistedReadIds || []);
    const userCtx = { uid: currentUserId, role: currentRole };

    const mapped = mergedRawDocs
      .map((docItem) => {
        const normalized = NotificationRepository.mapDoc(docItem.id, docItem);
        const isPersonalTarget = Boolean(currentUserId && normalized.targetUserId === currentUserId);
        // Individual read state: per-user user_preferences/{uid}.readNotificationIds is authoritative
        // for shared role/broadcast notifications; personal docs also respect doc.read === true.
        const effectiveRead = readSet.has(normalized.id) || (isPersonalTarget && normalized.read === true);
        return {
          ...normalized,
          read: effectiveRead,
        };
      })
      .filter((item) => NotificationRepository.matchesFilters(item, undefined, userCtx));

    const unread = mapped.filter((n) => !n.read).length;

    const filtered = mapped.filter((item) =>
      NotificationRepository.matchesFilters(item, activeFilters, userCtx)
    );

    filtered.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    return {
      notifications: filtered,
      allUserNotifications: mapped,
      unreadCount: unread,
    };
  }, [mergedRawDocs, persistedReadIds, currentUserId, currentRole, activeFilters]);

  // Mark single notification as read/unread individually for the current user
  const markAsRead = useCallback(
    async (id: string, read = true) => {
      if (!id || !currentUserId) return;
      const target = allUserNotifications.find((n) => n.id === id);
      if (!target) return;

      setPersistedReadIds((prev) => mergeReadNotificationIds(prev, [id], read));

      // Only mirror onto notifications/{id} for the personal recipient (never on shared role/broadcast docs or AUDITOR)
      if (target.targetUserId === currentUserId && currentRole !== "AUDITOR") {
        await NotificationRepository.markAsRead(id, read).catch((err) => {
          console.warn("[useNotifications] Personal notification read sync notice:", err);
        });
      }
    },
    [allUserNotifications, currentUserId, currentRole, setPersistedReadIds]
  );

  // Mark all accessible unread notifications as read individually for the current user
  const markAllAsRead = useCallback(async () => {
    if (!currentBusinessId || !currentUserId) return;
    const unreadTargets = allUserNotifications.filter((n) => !n.read);
    if (unreadTargets.length === 0) return;

    const unreadIds = unreadTargets.map((n) => n.id);
    setPersistedReadIds((prev) => mergeReadNotificationIds(prev, unreadIds, true));
    toast.success("Toutes les notifications ont été marquées comme lues");
  }, [currentBusinessId, currentUserId, allUserNotifications, setPersistedReadIds]);

  // Delete notification (Firestore Rules enforce isSuperAdmin || isTenantAdminOrManager)
  const deleteNotification = useCallback(async (id: string) => {
    try {
      await NotificationRepository.delete(id);
      toast.success("Notification supprimée");
    } catch (err: any) {
      console.error("[useNotifications] Failed to delete notification:", err);
      toast.error("Impossible de supprimer la notification");
      throw err;
    }
  }, []);

  // Create new notification
  const createNotification = useCallback(
    async (dto: CreateNotificationDTO) => {
      try {
        const id = await NotificationRepository.create({
          ...dto,
          businessId: dto.businessId || currentBusinessId,
        });
        return id;
      } catch (err: any) {
        console.error("[useNotifications] Failed to create notification:", err);
        toast.error("Erreur lors de la création de la notification");
        throw err;
      }
    },
    [currentBusinessId]
  );

  return {
    notifications,
    allUserNotifications,
    unreadCount,
    loading,
    error,
    refresh,
    markAsRead,
    markAllAsRead,
    deleteNotification,
    createNotification,
    filterType,
    setFilterType,
    filterRead,
    setFilterRead,
    filterSeverity,
    setFilterSeverity,
    datePreset,
    setDatePreset,
    startDate,
    setStartDate,
    endDate,
    setEndDate,
    searchQuery,
    setSearchQuery,
  };
}
