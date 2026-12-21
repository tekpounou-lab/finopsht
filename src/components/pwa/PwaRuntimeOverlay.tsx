import React from "react";
import { RefreshCw, WifiOff, ShieldCheck, X } from "lucide-react";
import { usePWA } from "../../hooks/usePWA";

/**
 * Global PWA Runtime Overlay mounted inside AppProviders:
 * 1. Explicit Offline Screen: masks workspace DOM while offline so financial/tenant
 *    operations require a real server connection and no stale data is actionable offline.
 *    Preserves the active route & query parameters and offers explicit retry.
 * 2. Controlled Update Banner: notifies user when a new FINOPS version is waiting
 *    without interrupting an ongoing form or financial validation.
 */
export const PwaRuntimeOverlay: React.FC = () => {
  const {
    isOnline,
    isCheckingConnection,
    lastReconnectError,
    retryConnection,
    updateAvailable,
    isApplyingUpdate,
    updateDismissed,
    applyUpdate,
    dismissUpdate,
  } = usePWA();

  const currentPath =
    typeof window !== "undefined" && window.location
      ? `${window.location.pathname}${window.location.search}`
      : "/";

  return (
    <>
      {!isOnline && (
        <div
          id="finops-pwa-offline-screen"
          data-testid="pwa-offline-screen"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="pwa-offline-title"
          className="fixed inset-0 z-[200] bg-slate-950/98 backdrop-blur-md flex items-center justify-center p-6 text-slate-100"
        >
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-800 p-8 shadow-2xl text-center">
            <div className="w-14 h-14 mx-auto mb-5 rounded-2xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center text-rose-400">
              <WifiOff className="w-7 h-7" />
            </div>

            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-lg bg-rose-500/10 border border-rose-500/25 text-rose-300 text-[11px] font-bold uppercase tracking-wider mb-3">
              <span className="w-2 h-2 rounded-full bg-rose-500" />
              Hors ligne
            </div>

            <h2 id="pwa-offline-title" className="text-xl font-bold text-slate-100 mb-2">
              Connexion Internet requise
            </h2>

            <p className="text-sm text-slate-400 leading-relaxed mb-4">
              FINOPS a perdu la connexion au serveur. Votre position actuelle est conservée et
              reprendra automatiquement dès le retour du réseau.
            </p>

            <div className="rounded-xl bg-slate-950/80 border border-slate-800/90 p-3.5 text-left text-xs text-slate-300 mb-5 space-y-2">
              <div className="flex items-start gap-2">
                <ShieldCheck className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
                <span>
                  <strong className="text-slate-100">Sécurité FINOPS :</strong> les validations et
                  opérations financières exigent une connexion réelle au serveur. Aucune écriture
                  n'est simulée hors ligne.
                </span>
              </div>
              <div className="text-[11px] font-mono text-slate-500 truncate pl-6">
                Route préservée : {currentPath}
              </div>
            </div>

            {lastReconnectError && (
              <p
                data-testid="pwa-offline-error"
                className="text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-xl px-3 py-2 mb-4"
              >
                {lastReconnectError}
              </p>
            )}

            <button
              type="button"
              id="btn-pwa-retry-connection"
              data-testid="pwa-retry-connection"
              onClick={() => void retryConnection()}
              disabled={isCheckingConnection}
              className="w-full py-3 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-60 text-slate-950 font-bold text-sm transition flex items-center justify-center gap-2 cursor-pointer shadow-lg shadow-cyan-600/20"
            >
              <RefreshCw className={`w-4 h-4 ${isCheckingConnection ? "animate-spin" : ""}`} />
              <span>{isCheckingConnection ? "Vérification en cours..." : "Réessayer"}</span>
            </button>
          </div>
        </div>
      )}

      {isOnline && updateAvailable && !updateDismissed && (
        <div
          id="finops-pwa-update-banner"
          data-testid="pwa-update-banner"
          role="status"
          aria-live="polite"
          className="fixed bottom-4 right-4 z-[120] w-[calc(100vw-2rem)] max-w-sm rounded-2xl bg-slate-900 border border-cyan-500/40 p-4 shadow-2xl text-slate-100"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-400 shrink-0 mt-0.5">
                <RefreshCw className={`w-4 h-4 ${isApplyingUpdate ? "animate-spin" : ""}`} />
              </div>
              <div>
                <h3 className="text-xs font-bold text-slate-100">
                  Nouvelle version de FINOPS disponible
                </h3>
                <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                  Terminez votre opération en cours, puis mettez à jour pour charger la dernière
                  version sécurisée.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={dismissUpdate}
              disabled={isApplyingUpdate}
              className="p-1 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800 cursor-pointer shrink-0"
              aria-label="Fermer la notification de mise à jour"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="mt-3.5 flex items-center justify-end gap-2">
            <button
              type="button"
              data-testid="pwa-update-later"
              onClick={dismissUpdate}
              disabled={isApplyingUpdate}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold transition cursor-pointer"
            >
              Plus tard
            </button>
            <button
              type="button"
              id="btn-pwa-apply-update"
              data-testid="pwa-update-apply"
              onClick={() => applyUpdate()}
              disabled={isApplyingUpdate}
              className="px-3.5 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-60 text-slate-950 text-xs font-bold transition cursor-pointer flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isApplyingUpdate ? "animate-spin" : ""}`} />
              <span>{isApplyingUpdate ? "Mise à jour..." : "Mettre à jour"}</span>
            </button>
          </div>
        </div>
      )}
    </>
  );
};
