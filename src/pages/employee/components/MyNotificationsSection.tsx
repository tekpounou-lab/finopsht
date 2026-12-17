import React from "react";
import { Bell, Check, AlertCircle, Loader2, RefreshCw, Inbox } from "lucide-react";
import { Employee, ERPEvent } from "../../../types";
import { useNotifications } from "../../../hooks/useNotifications";
import { NotificationCard } from "../../../components/notifications/NotificationCard";

interface MyNotificationsSectionProps {
  employee: Employee;
  events: ERPEvent[];
  tw: any;
}

export const MyNotificationsSection: React.FC<MyNotificationsSectionProps> = ({
  employee,
}) => {
  const businessId = employee?.business_id || (employee as any)?.businessId || undefined;
  const {
    notifications,
    allUserNotifications,
    unreadCount,
    loading,
    error,
    refresh,
    markAsRead,
    markAllAsRead,
    filterRead,
    setFilterRead,
  } = useNotifications(businessId);

  const isUnreadOnly = filterRead === "UNREAD";

  return (
    <div className="space-y-6" id="view-notifications-section">
      <div className="p-6 rounded-2xl bg-gradient-to-r from-slate-900 via-slate-900/90 to-cyan-950/40 border border-slate-800 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-100 uppercase tracking-tight flex items-center gap-2">
            <Bell className="w-5 h-5 text-cyan-400" />
            Centre de Notifications Personnelles
          </h2>
          <p className="text-xs text-slate-400 font-mono mt-1">
            Flux temps réel sécurisé de vos alertes personnelles et annonces d'équipe.
          </p>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <div className="bg-slate-950 border border-slate-800 rounded-xl p-1 flex items-center text-xs font-mono">
            <button
              type="button"
              onClick={() => setFilterRead("ALL")}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer ${
                !isUnreadOnly
                  ? "bg-cyan-500/20 text-cyan-400 font-bold border border-cyan-500/30"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Toutes ({allUserNotifications.length})
            </button>
            <button
              type="button"
              onClick={() => setFilterRead("UNREAD")}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer ${
                isUnreadOnly
                  ? "bg-cyan-500/20 text-cyan-400 font-bold border border-cyan-500/30"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Non Lues ({unreadCount})
            </button>
          </div>

          <button
            type="button"
            onClick={() => refresh()}
            disabled={loading}
            className="p-2 bg-slate-950 border border-slate-800 hover:border-slate-700 text-slate-300 rounded-xl transition cursor-pointer"
            title="Rafraîchir"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin text-cyan-400" : ""}`} />
          </button>

          <button
            type="button"
            onClick={() => markAllAsRead()}
            disabled={unreadCount === 0}
            className="px-3 py-2 bg-slate-950 border border-slate-800 hover:border-cyan-500/40 disabled:opacity-40 text-cyan-400 text-xs font-mono font-bold rounded-xl transition flex items-center gap-1.5 cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" /> Tout marquer comme lu
          </button>
        </div>
      </div>

      {/* Explicit Error Banner with Retry */}
      {error && (
        <div
          role="alert"
          data-testid="employee-notifications-error-banner"
          className="p-4 rounded-2xl border border-rose-500/40 bg-rose-950/30 text-rose-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div>
              <p className="text-xs font-semibold">
                {error.category === "PERMISSION_DENIED"
                  ? "Accès refusé aux notifications"
                  : error.category === "NETWORK"
                    ? "Connexion interrompue"
                    : "Erreur de chargement des notifications"}
              </p>
              <p className="text-[11px] text-rose-300/90 mt-0.5">{error.message}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => refresh()}
            className="shrink-0 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition cursor-pointer"
          >
            Réessayer
          </button>
        </div>
      )}

      {/* NOTIFICATIONS LIST */}
      <div className="space-y-3">
        {loading && notifications.length === 0 ? (
          <div className="p-12 rounded-2xl border border-slate-800 bg-slate-900/40 flex flex-col items-center justify-center gap-3 text-slate-400">
            <Loader2 className="w-6 h-6 text-cyan-400 animate-spin" />
            <p className="text-xs font-mono">Chargement de vos notifications...</p>
          </div>
        ) : notifications.length > 0 ? (
          notifications.map((notif) => (
            <NotificationCard
              key={notif.id}
              notification={notif}
              onMarkAsRead={markAsRead}
              currentLang="fr"
            />
          ))
        ) : !error ? (
          <div className="p-12 rounded-2xl border border-slate-800 bg-slate-900/40 flex flex-col items-center justify-center text-center gap-2">
            <Inbox className="w-8 h-8 text-slate-600" />
            <p className="text-sm font-semibold text-slate-200">Aucune notification à afficher</p>
            <p className="text-xs text-slate-500">
              {isUnreadOnly
                ? "Vous avez consulté toutes vos notifications."
                : "Vos alertes personnelles apparaîtront ici en temps réel."}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
};
