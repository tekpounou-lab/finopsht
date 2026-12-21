import React, { useState } from "react";
import { Download, Smartphone, X, Share } from "lucide-react";
import { usePWA } from "../../hooks/usePWA";

export interface PwaInstallButtonProps {
  variant?: "topbar" | "navbar" | "drawer";
  className?: string;
}

/**
 * Displays an install trigger ONLY when Chrome/Edge reports installability
 * (beforeinstallprompt) or on iOS Safari when not yet installed.
 * Renders nothing on unsupported browsers or when already running in standalone mode.
 */
export const PwaInstallButton: React.FC<PwaInstallButtonProps> = ({
  variant = "topbar",
  className = "",
}) => {
  const { isInstallable, isInstalled, isIOS, promptInstall } = usePWA();
  const [isPrompting, setIsPrompting] = useState(false);
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  // Strict requirement: hide button when already installed or unsupported
  if (isInstalled || (!isInstallable && !isIOS)) {
    return null;
  }

  const handleInstallClick = async () => {
    if (isInstallable) {
      setIsPrompting(true);
      try {
        await promptInstall();
      } finally {
        setIsPrompting(false);
      }
      return;
    }

    if (isIOS) {
      setShowIOSGuide(true);
    }
  };

  const baseStyles =
    variant === "drawer"
      ? "w-full justify-center px-4 py-2.5 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-cyan-300 text-xs font-semibold"
      : variant === "navbar"
      ? "px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-cyan-300 text-xs font-mono font-bold"
      : "px-2.5 sm:px-3 py-1.5 rounded-xl bg-cyan-500/10 hover:bg-cyan-500/20 border border-cyan-500/30 text-cyan-300 text-xs font-semibold";

  return (
    <>
      <button
        type="button"
        id="btn-pwa-install"
        data-testid="pwa-install-button"
        onClick={handleInstallClick}
        disabled={isPrompting}
        className={`inline-flex items-center gap-1.5 transition-all cursor-pointer shrink-0 disabled:opacity-60 ${baseStyles} ${className}`}
        title="Installer l'application FINOPS sur cet appareil"
        aria-label="Installer FINOPS"
      >
        {isInstallable ? (
          <Download className="w-3.5 h-3.5 shrink-0" />
        ) : (
          <Smartphone className="w-3.5 h-3.5 shrink-0" />
        )}
        <span className={variant === "topbar" ? "hidden sm:inline" : ""}>
          {isPrompting ? "Installation..." : "Installer FINOPS"}
        </span>
      </button>

      {showIOSGuide && (
        <div
          className="fixed inset-0 z-[210] flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pwa-ios-guide-title"
        >
          <div className="w-full max-w-sm rounded-2xl bg-slate-900 border border-slate-800 p-6 shadow-2xl text-slate-100">
            <div className="flex items-start justify-between gap-3 mb-4">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-400">
                  <Smartphone className="w-5 h-5" />
                </div>
                <div>
                  <h3 id="pwa-ios-guide-title" className="text-sm font-bold text-slate-100">
                    Installer FINOPS sur iPhone / iPad
                  </h3>
                  <p className="text-[11px] text-slate-400">Installation directe via Safari</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 cursor-pointer"
                aria-label="Fermer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <ol className="space-y-3 text-xs text-slate-300 leading-relaxed mb-5">
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-md bg-slate-800 border border-slate-700 text-cyan-400 font-bold flex items-center justify-center shrink-0">
                  1
                </span>
                <span>
                  Touchez le bouton <strong className="text-slate-100 inline-flex items-center gap-1">Partager <Share className="w-3 h-3 inline" /></strong> dans la barre d'outils Safari.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-md bg-slate-800 border border-slate-700 text-cyan-400 font-bold flex items-center justify-center shrink-0">
                  2
                </span>
                <span>
                  Sélectionnez <strong className="text-slate-100">Sur l'écran d'accueil</strong> puis confirmez <strong className="text-slate-100">Ajouter</strong>.
                </span>
              </li>
            </ol>

            <button
              type="button"
              onClick={() => setShowIOSGuide(false)}
              className="w-full py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold text-xs transition cursor-pointer"
            >
              Compris
            </button>
          </div>
        </div>
      )}
    </>
  );
};
