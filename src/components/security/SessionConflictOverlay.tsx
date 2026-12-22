import React from "react";
import { ShieldAlert, LogOut, RefreshCw, WifiOff } from "lucide-react";
import { useAuth } from "../../hooks/useAuth";

/**
 * FINOPS ERP — FTDS GATE 25B-1
 * Displays a clear blocking notice when another device already holds the active session
 * (HTTP 409 SESSION_ALREADY_ACTIVE) or when the session store cannot be verified (503).
 * Never overwrites or revokes the other device's active session automatically.
 */
export const SessionConflictOverlay: React.FC = () => {
  const {
    user,
    uniqueSessionStatus,
    uniqueSessionError,
    retryUniqueSessionClaim,
    logout
  } = useAuth();

  if (!user) return null;
  if (
    uniqueSessionStatus !== "CONFLICT" &&
    uniqueSessionStatus !== "UNAVAILABLE" &&
    uniqueSessionStatus !== "EXPIRED"
  ) {
    return null;
  }

  const isConflict = uniqueSessionStatus === "CONFLICT";
  const isExpired = uniqueSessionStatus === "EXPIRED";

  const title = isConflict
    ? "Session déjà active sur un autre appareil"
    : isExpired
      ? "Session expirée"
      : "Vérification de session indisponible";

  const defaultMessage = isConflict
    ? "Votre compte dispose déjà d'une session active sur un autre appareil ou navigateur. Pour protéger vos données, la session existante n'a pas été remplacée. Déconnectez-vous sur l'autre appareil ou attendez son expiration automatique."
    : isExpired
      ? "Votre session unique a expiré ou a été fermée. Veuillez réessayer ou vous reconnecter."
      : "Le service de vérification de session est momentanément indisponible. Réessayez dans un instant.";

  return (
    <div
      className="fixed inset-0 z-[100] bg-slate-950/95 backdrop-blur-md flex items-center justify-center p-4"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="ftds-session-title"
    >
      <div className="max-w-md w-full bg-slate-900 border border-slate-700 rounded-2xl p-8 text-center shadow-2xl space-y-5">
        <div
          className={`w-16 h-16 mx-auto rounded-full flex items-center justify-center ${
            isConflict ? "bg-amber-500/10 text-amber-400" : "bg-rose-500/10 text-rose-400"
          }`}
        >
          {isConflict ? (
            <ShieldAlert className="w-8 h-8" />
          ) : (
            <WifiOff className="w-8 h-8" />
          )}
        </div>

        <div className="space-y-2">
          <h2 id="ftds-session-title" className="text-lg font-bold text-slate-100">
            {title}
          </h2>
          <p className="text-sm text-slate-400 leading-relaxed">
            {uniqueSessionError || defaultMessage}
          </p>
          {isConflict && (
            <p className="text-xs font-mono text-amber-300/80 pt-1">
              Code : SESSION_ALREADY_ACTIVE
            </p>
          )}
        </div>

        <div className="flex flex-col gap-2.5 pt-2">
          <button
            type="button"
            onClick={() => void retryUniqueSessionClaim()}
            className="w-full py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold text-sm flex items-center justify-center gap-2 transition"
          >
            <RefreshCw className="w-4 h-4" />
            Réessayer
          </button>
          <button
            type="button"
            onClick={() => void logout()}
            className="w-full py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium text-sm flex items-center justify-center gap-2 transition"
          >
            <LogOut className="w-4 h-4" />
            Se déconnecter
          </button>
        </div>
      </div>
    </div>
  );
};
