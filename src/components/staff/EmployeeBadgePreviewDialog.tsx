import React, { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X, Printer, Download, AlertCircle, RefreshCw, ShieldCheck } from "lucide-react";
import { useReactToPrint } from "react-to-print";
import { usePrintReady } from "../../hooks/usePrintReady";
import { EmployeeBadgeCard } from "./EmployeeBadgeCard";
import { generateBadgePdf } from "../../lib/generateBadgePdf";

interface EmployeeBadgePreviewDialogProps {
  isOpen: boolean;
  onClose: () => void;
  employee: any;
  businessName: string;
  branchName: string;
  departmentName: string;
  badgeToken: string;
  signature: string;
  qrPayload?: string;
  status?: string;
  expiresAt?: string;
  canRegenerate?: boolean;
  isRegenerating?: boolean;
  onRegenerate?: () => Promise<void> | void;
}

export function EmployeeBadgePreviewDialog({
  isOpen,
  onClose,
  employee,
  businessName,
  branchName,
  departmentName,
  badgeToken,
  signature,
  qrPayload,
  status = "ACTIVE",
  expiresAt,
  canRegenerate = false,
  isRegenerating = false,
  onRegenerate
}: EmployeeBadgePreviewDialogProps) {
  const badgeRef = useRef<HTMLDivElement>(null);
  const { isLayoutReady } = usePrintReady();
  const [printError, setPrintError] = useState<string | null>(null);
  const [confirmRegen, setConfirmRegen] = useState<boolean>(false);

  const handlePrint = useReactToPrint({
    contentRef: badgeRef,
    documentTitle: `Badge_${employee?.name || "Employee"}_${businessName}`,
    onBeforePrint: () => {
      if (!isLayoutReady) {
        setPrintError("Impression indisponible: le layout n'est pas prêt.");
        return Promise.reject("Layout not ready");
      }
      return Promise.resolve();
    },
    onAfterPrint: () => {
      setPrintError(null);
    },
    onPrintError: () => {
      setPrintError("Impression indisponible ou bloquée par le navigateur.");
    }
  });

  const handleDownloadPDF = async () => {
    if (!badgeRef.current || !qrPayload) return;
    try {
      setPrintError(null);
      await generateBadgePdf(badgeRef.current, `Badge_${employee?.name || "Employee"}.pdf`);
    } catch {
      setPrintError("Erreur génération PDF");
    }
  };

  if (!isOpen) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm print:bg-transparent print:p-0">
      <div className="bg-slate-900 border border-slate-800 rounded-xl shadow-2xl w-full max-w-md flex flex-col overflow-hidden max-h-full print:border-none print:shadow-none print:max-w-none print:p-0">
        {/* Header - Hides on Print */}
        <div className="flex items-center justify-between p-4 border-b border-slate-800 print:hidden shrink-0">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <h2 className="text-sm font-bold text-slate-100 uppercase tracking-wider font-mono">
              Badge Officiel Persisté
            </h2>
          </div>
          <button
            onClick={onClose}
            className="p-1 hover:bg-slate-800 rounded-md text-slate-400 hover:text-slate-200 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Area */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-slate-950 flex flex-col items-center justify-center print:p-0 print:bg-white shrink-0 overflow-x-hidden">
          {printError && (
            <div className="mb-4 text-[10px] font-black uppercase tracking-widest text-rose-400 flex items-center gap-1.5 bg-rose-950/30 p-2.5 rounded-lg border border-rose-500/20 print:hidden w-full max-w-xs">
              <AlertCircle className="w-4 h-4 shrink-0" />
              {printError}
            </div>
          )}

          <div className="mb-3 flex flex-wrap items-center justify-center gap-2 text-[10px] font-mono print:hidden">
            <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-bold">
              {status}
            </span>
            <span className="text-slate-400">ID: {badgeToken}</span>
            {expiresAt && (
              <span className="text-slate-500">Exp: {String(expiresAt).slice(0, 10)}</span>
            )}
          </div>

          <div className="print:m-0 shadow-2xl print:shadow-none bg-white font-sans rounded-2xl overflow-hidden transform scale-95 xs:scale-100 transition-transform origin-center">
            <EmployeeBadgeCard
              ref={badgeRef}
              employee={employee}
              businessName={businessName}
              branchName={branchName}
              departmentName={departmentName}
              badgeToken={badgeToken}
              signature={signature}
              qrPayload={qrPayload}
            />
          </div>

          {confirmRegen && canRegenerate && onRegenerate && (
            <div className="mt-4 p-3 rounded-xl bg-amber-950/40 border border-amber-500/40 text-xs text-amber-200 w-full space-y-2 print:hidden">
              <p>
                La régénération révoquera immédiatement l'ancien badge ({badgeToken}) et créera un nouveau QR code.
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmRegen(false)}
                  className="px-3 py-1 rounded bg-slate-800 text-slate-300 text-[11px] font-bold"
                >
                  Annuler
                </button>
                <button
                  type="button"
                  disabled={isRegenerating}
                  onClick={async () => {
                    await onRegenerate();
                    setConfirmRegen(false);
                  }}
                  className="px-3 py-1 rounded bg-amber-500 text-slate-950 text-[11px] font-bold disabled:opacity-50"
                >
                  {isRegenerating ? "Rotation..." : "Confirmer Régénération"}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="p-4 bg-slate-900 border-t border-slate-800 flex flex-wrap items-center gap-2 print:hidden shrink-0">
          <button
            type="button"
            onClick={() => handlePrint()}
            disabled={!isLayoutReady || !qrPayload}
            className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl font-bold text-[10px] uppercase tracking-wider transition border border-slate-700 flex items-center gap-1.5 disabled:opacity-50"
          >
            <Printer className="w-3.5 h-3.5" />
            Imprimer
          </button>

          {canRegenerate && onRegenerate && (
            <button
              type="button"
              disabled={isRegenerating}
              onClick={() => setConfirmRegen(true)}
              className="px-4 py-2.5 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/40 rounded-xl font-bold text-[10px] uppercase tracking-wider transition flex items-center gap-1.5 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRegenerating ? "animate-spin" : ""}`} />
              Régénérer
            </button>
          )}

          <button
            type="button"
            className="flex-1 py-2.5 bg-cyan-600 hover:bg-cyan-500 text-slate-950 rounded-xl font-black text-[10px] uppercase tracking-widest transition-all shadow-lg flex justify-center items-center gap-2 disabled:opacity-50"
            onClick={handleDownloadPDF}
            disabled={!isLayoutReady || !qrPayload}
          >
            <Download className="w-4 h-4" />
            Télécharger PDF
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
