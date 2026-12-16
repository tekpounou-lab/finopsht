import React, { useState, useRef } from "react";
import { Download, ShieldCheck, Sparkles, Calendar, Clock, MapPin } from "lucide-react";
import { Employee, EmployeeBadge } from "../../../types";
import { InteractiveQrBadge } from "./InteractiveQrBadge";
import { QRCodeSVG } from "qrcode.react";
import { toast } from "sonner";
import { exportEmployeeBadgePdf, exportEmployeeBadgePng } from "../../../lib/generateBadgePdf";
import { BadgeRepository, type BadgeEffectiveStatus } from "../../../repositories/BadgeRepository";
import { formatDateOnlyFR } from "../../../domains/attendance/attendanceCalculator";

const BADGE_SELF_ISSUE_ROLES = new Set(["OWNER", "ADMIN", "MANAGER", "SUPER_ADMIN"]);

interface MyBadgeSectionProps {
  employee: Employee;
  badge?: EmployeeBadge;
  latestBadge?: EmployeeBadge;
  effectiveStatus?: BadgeEffectiveStatus;
  isLoadingBadge?: boolean;
  onBadgeIssued?: (badge: EmployeeBadge) => void;
  deptName: string;
  branchName: string;
  tw: any;
  onRequestLeave?: () => void;
}

export const MyBadgeSection: React.FC<MyBadgeSectionProps> = ({
  employee,
  badge,
  latestBadge,
  effectiveStatus,
  isLoadingBadge = false,
  onBadgeIssued,
  deptName,
  branchName,
  tw,
  onRequestLeave,
}) => {
  const [isDownloading, setIsDownloading] = useState(false);
  const [isDownloadingPng, setIsDownloadingPng] = useState(false);
  const downloadRef = useRef<HTMLDivElement>(null);

  const hasIssuedBadge = Boolean(badge?.qrPayload && badge.qrPayload.trim().length > 0);
  const resolvedStatus: BadgeEffectiveStatus =
    effectiveStatus || (hasIssuedBadge ? "ACTIVE" : "NONE");
  const refBadge = badge || latestBadge;
  const formattedExpiry = refBadge?.expiresAt
    ? formatDateOnlyFR(String(refBadge.expiresAt).substring(0, 10))
    : "Non disponible";
  const badgeSignature = badge?.signature || "";
  const payloadValue = badge?.qrPayload || "";
  const canSelfIssueBadge = BADGE_SELF_ISSUE_ROLES.has(String(employee.role || "").toUpperCase());

  const handleDownloadPdf = async () => {
    if (isDownloading) return;
    setIsDownloading(true);

    try {
      let targetBadge = badge;

      // If no active badge is loaded yet, attempt one direct lookup (Firestore + backend API)
      if (!targetBadge?.qrPayload && employee.id) {
        const fetched = await BadgeRepository.getBadgeByEmployee(
          employee.id,
          employee.business_id || (employee as any).businessId
        );
        if (fetched && fetched.qrPayload) {
          targetBadge = fetched;
          onBadgeIssued?.(fetched);
        }
      }

      // If still no badge and the user has badge-issuance authority, issue it atomically via backend
      if (!targetBadge?.qrPayload && canSelfIssueBadge) {
        const businessId = employee.business_id || (employee as any).businessId;
        if (businessId && employee.id) {
          try {
            const issued = await BadgeRepository.generateBadge({
              employeeId: employee.id,
              businessId,
              branchId: employee.branchId || (employee as any).branch_id || "",
              departmentId: employee.departmentId || (employee as any).department_id || "",
              role: employee.role,
              type: "QR",
              actor: { id: employee.id, name: employee.name, role: employee.role },
            });
            targetBadge = issued;
            onBadgeIssued?.(issued);
            // Allow React to flush the newly issued QR SVG into downloadRef before capture
            await new Promise((resolve) => setTimeout(resolve, 120));
          } catch (issueErr: any) {
            if (issueErr?.code === "TARGET_EMPLOYEE_NOT_FOUND") {
              toast.error(
                "Votre fiche employé doit d'abord être enregistrée dans le module RH avant d'émettre un badge officiel."
              );
              return;
            }
            throw issueErr;
          }
        }
      }

      if (!targetBadge?.qrPayload || !targetBadge.qrPayload.trim()) {
        toast.info(
          "Aucun badge actif n'a encore été émis pour votre compte. Veuillez contacter votre responsable RH pour activer votre badge."
        );
        return;
      }

      await exportEmployeeBadgePdf({
        badgeElement: downloadRef.current,
        employee,
        badge: targetBadge,
        branchName,
        deptName,
      });

      toast.success("Badge téléchargé en PDF avec succès.");
    } catch (error: any) {
      console.error("Error generating badge PDF:", error);
      toast.error(error?.message || "Impossible de générer le PDF du badge. Veuillez réessayer.");
    } finally {
      setIsDownloading(false);
    }
  };

  const handleDownloadPng = async () => {
    if (isDownloadingPng || isDownloading) return;
    setIsDownloadingPng(true);
    try {
      if (!badge?.qrPayload || !badge.qrPayload.trim()) {
        toast.info(
          "Aucun badge actif n'a encore été émis pour votre compte. Veuillez contacter votre responsable RH pour activer votre badge."
        );
        return;
      }
      await exportEmployeeBadgePng({
        badgeElement: downloadRef.current,
        employee,
        badge,
        branchName,
        deptName,
      });
      toast.success("Badge téléchargé en image PNG haute définition.");
    } catch (error: any) {
      console.error("Error generating badge PNG:", error);
      toast.error(error?.message || "Impossible de générer l'image PNG du badge. Veuillez réessayer.");
    } finally {
      setIsDownloadingPng(false);
    }
  };

  return (
    <div className="space-y-6" id="view-badge-section">
      {/* Hidden badge for PDF generation */}
      <div 
        ref={downloadRef} 
        style={{ 
          backgroundColor: "#ffffff", 
          color: "#0f172a",
          width: "400px",
          borderRadius: "2.5rem",
          padding: "2.5rem",
          display: "none",
          flexDirection: "column",
          alignItems: "center",
          position: "relative",
          borderWidth: "12px",
          borderStyle: "solid",
          borderColor: "#f1f5f9"
        }}
      >
        <div className="w-full flex justify-between items-center mb-10 pb-6" style={{ borderBottomWidth: "2px", borderBottomStyle: "solid", borderBottomColor: "#f1f5f9" }}>
          <div className="flex flex-col">
            <span className="text-sm font-black tracking-tighter uppercase italic" style={{ color: "#0f172a" }}>FINOPS ERP</span>
            <span className="text-[10px] font-bold uppercase tracking-widest mt-1" style={{ color: "#94a3b8" }}>Enterprise Asset</span>
          </div>
          <div className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ backgroundColor: "#0f172a" }}>
            <ShieldCheck className="w-6 h-6" style={{ color: "#22d3ee" }} />
          </div>
        </div>

        <div
          data-qr-svg-host="true"
          className="w-56 h-56 p-2 rounded-[2rem] border-4 mb-8 flex items-center justify-center relative"
          style={{ backgroundColor: "#ffffff", borderColor: "#0f172a", borderStyle: "solid" }}
        >
          {hasIssuedBadge ? (
            <>
              <QRCodeSVG 
                value={payloadValue} 
                size={185} 
                level="M" 
                fgColor="#000000" 
                bgColor="#ffffff" 
                includeMargin={true}
                marginSize={2}
              />
              <div className="absolute -bottom-3 text-white text-[10px] font-mono px-4 py-1.5 rounded-full border-2 border-white" style={{ backgroundColor: "#0f172a", borderStyle: "solid", borderColor: "#ffffff" }}>
                HMAC:{badgeSignature.substring(0, 8) || "SIGNED"}
              </div>
            </>
          ) : (
            <div className="w-full h-full flex items-center justify-center text-center text-xs font-mono font-bold text-amber-700 bg-amber-50 border border-dashed border-amber-300 rounded-2xl p-4">
              BADGE NON ÉMIS
            </div>
          )}
        </div>

        <div className="text-center space-y-2 mb-10">
          <h3 className="font-black text-3xl tracking-tight uppercase" style={{ color: "#0f172a" }}>
            {employee.name}
          </h3>
          <p className="text-sm font-mono font-bold tracking-widest uppercase" style={{ color: "#0891b2" }}>
            {employee.role}
          </p>
          <div className="flex flex-col items-center gap-1 mt-4">
            <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase" style={{ color: "#64748b" }}>
              <MapPin className="w-3 h-3" style={{ color: "#94a3b8" }} /> {branchName}
            </div>
            <p className="text-[10px] font-mono tracking-widest" style={{ color: "#94a3b8" }}>ID: {String(employee?.id || "").toUpperCase()}</p>
          </div>
        </div>

        <div className="w-full pt-8 text-[8px] font-mono uppercase tracking-[0.3em] text-center" style={{ borderTopWidth: "2px", borderTopStyle: "solid", borderTopColor: "#f1f5f9", color: "#94a3b8" }}>
          Signature HMAC-SHA256 • Expire : {formattedExpiry}
        </div>
      </div>

      <div className="p-6 rounded-2xl bg-gradient-to-r from-slate-900 via-slate-900/90 to-cyan-950/40 border border-slate-800 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-100 uppercase tracking-tight flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-cyan-400" />
            Mon Badge Digital & Hologramme QR
          </h2>
          <p className="text-xs text-slate-400 font-mono mt-1">
            Pièce d'identité d'entreprise immuable et cryptée par signature HMAC SHA-256.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onRequestLeave && (
            <button
              type="button"
              onClick={onRequestLeave}
              className="px-4 py-2 bg-emerald-500/10 border border-emerald-500/30 hover:border-emerald-400/50 text-emerald-400 text-xs font-mono font-bold rounded-xl transition flex items-center gap-2 cursor-pointer shadow-lg shadow-emerald-500/5"
            >
              <Calendar className="w-4 h-4" /> Demander un Congé
            </button>
          )}
          {hasIssuedBadge && (
            <button
              type="button"
              onClick={handleDownloadPng}
              disabled={isDownloadingPng || isDownloading || isLoadingBadge}
              title="Télécharger votre badge au format image PNG (optimisé mobile)"
              className="px-4 py-2 bg-slate-900 border border-cyan-500/30 hover:border-cyan-400/60 text-cyan-300 text-xs font-mono font-bold rounded-xl transition flex items-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <Download className="w-4 h-4" /> {isDownloadingPng ? "Génération..." : "Image PNG"}
            </button>
          )}
          <button
            type="button"
            onClick={handleDownloadPdf}
            disabled={isDownloading || isLoadingBadge}
            title={
              hasIssuedBadge
                ? "Télécharger votre badge officiel au format PDF"
                : canSelfIssueBadge
                  ? "Générer et télécharger votre badge officiel au format PDF"
                  : "Vérifier et télécharger votre badge officiel"
            }
            className="px-4 py-2 bg-cyan-500/10 border border-cyan-500/30 hover:border-cyan-400/50 text-cyan-400 text-xs font-mono font-bold rounded-xl transition flex items-center gap-2 cursor-pointer disabled:opacity-50"
          >
            {isDownloading || isLoadingBadge ? (
              <Clock className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            {isDownloading
              ? "Génération..."
              : isLoadingBadge
                ? "Chargement..."
                : "Télécharger Badge"}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* BADGE SPECIFICATIONS & RULES */}
        <div className="lg:col-span-7 space-y-6">
          <div className="glass p-6 rounded-2xl border border-slate-800 space-y-4">
            <h3 className="text-sm font-bold text-slate-200 uppercase tracking-tight flex items-center gap-2 border-b border-slate-800 pb-3">
              <Sparkles className="w-4 h-4 text-cyan-400" />
              Spécifications du Badge de Sécurité
            </h3>

            <div className="space-y-3 font-sans text-xs">
              <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                <span className="text-[10px] font-mono text-slate-400 uppercase font-bold">Titulaire du Badge</span>
                <p className="text-slate-100 font-bold font-mono text-sm">{employee.name}</p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                  <span className="text-[10px] font-mono text-slate-400 uppercase font-bold">Rôle ERP</span>
                  <p className="text-cyan-400 font-bold font-mono">{employee.role}</p>
                </div>
                <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                  <span className="text-[10px] font-mono text-slate-400 uppercase font-bold">Identifiant Unique</span>
                  <p className="text-amber-400 font-bold font-mono">{employee.id}</p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                  <span className="text-[10px] font-mono text-slate-400 uppercase font-bold">Succursale</span>
                  <p className="text-slate-200 font-bold">{branchName}</p>
                </div>
                <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                  <span className="text-[10px] font-mono text-slate-400 uppercase font-bold">Département</span>
                  <p className="text-slate-200 font-bold">{deptName}</p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                  <span className="text-[10px] font-mono text-slate-400 uppercase font-bold">Statut du Badge</span>
                  <p className="text-slate-100 font-bold font-mono">{resolvedStatus}</p>
                </div>
                <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                  <span className="text-[10px] font-mono text-slate-400 uppercase font-bold">Date d'Expiration</span>
                  <p className="text-slate-200 font-bold font-mono">{formattedExpiry}</p>
                </div>
              </div>

              {resolvedStatus !== "ACTIVE" && (
                <div
                  className={`p-3 rounded-xl border text-xs font-mono ${
                    resolvedStatus === "REVOKED"
                      ? "bg-rose-500/10 border-rose-500/30 text-rose-300"
                      : "bg-amber-500/10 border-amber-500/30 text-amber-200"
                  }`}
                >
                  {resolvedStatus === "REVOKED" && "Badge révoqué : demandez une réémission à votre responsable RH."}
                  {resolvedStatus === "EXPIRED" && "Badge expiré : demandez un renouvellement à votre responsable RH."}
                  {resolvedStatus === "PENDING" && "Badge en attente d'activation par votre responsable RH."}
                  {resolvedStatus === "NONE" && "Aucun badge QR n'est actuellement émis pour votre fiche."}
                </div>
              )}

              <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-900 text-[11px] text-slate-400 space-y-1 font-mono">
                <p>✓ Badge valide pour pointage sur bornes biométriques et QR kiosk.</p>
                <p>✓ Interdiction de céder ou dupliquer ce badge sous peine de sanctions RH.</p>
              </div>
            </div>
          </div>
        </div>

        {/* BADGE VISUAL CARD */}
        <div className="lg:col-span-5">
          <InteractiveQrBadge
            employee={employee}
            badge={badge}
            latestBadge={latestBadge}
            effectiveStatus={resolvedStatus}
            branchName={branchName}
            deptName={deptName}
            tw={tw}
          />
        </div>
      </div>
    </div>
  );
};

