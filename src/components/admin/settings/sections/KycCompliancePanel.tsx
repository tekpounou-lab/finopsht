import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCheck2,
  Lock,
  ShieldAlert,
  ShieldCheck,
  UploadCloud,
  XCircle,
} from "lucide-react";
import { useBusinessContext } from "../../../../contexts/BusinessContext";
import { useAuth } from "../../../../hooks/useAuth";
import { PermissionService } from "../../../../services/PermissionService";
import { safeFetchJson } from "../../../../utils/safeFetch";

type KycStatus = "NOT_SUBMITTED" | "PENDING_REVIEW" | "APPROVED" | "REJECTED";

interface KycDocumentMeta {
  id: string;
  docType: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
}

interface KycSubmissionState {
  id: string;
  business_id: string;
  status: KycStatus;
  mode?: "ADMINISTRATIVE_ONLY" | "DOCUMENTARY";
  administrativeInfo?: {
    legalName?: string;
    nif?: string;
    registrationNumber?: string;
    address?: string;
    contactEmail?: string;
    contactPhone?: string;
    notes?: string;
  };
  documents: KycDocumentMeta[];
  submittedAt?: string;
  reviewedAt?: string;
  rejectionReason?: string;
}

const STORAGE_UNAVAILABLE_MESSAGE =
  "Le dépôt de documents KYC est temporairement indisponible. Les opérations administratives restent accessibles.";

export default function KycCompliancePanel() {
  const { currentBusiness } = useBusinessContext();
  const { role: authRole } = useAuth();
  const effectiveRole = String(authRole || PermissionService.getRole() || "").toUpperCase();
  const isSuperAdmin = effectiveRole === "SUPER_ADMIN";
  const canAccessKyc = Boolean(isSuperAdmin || effectiveRole === "OWNER");

  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [kyc, setKyc] = useState<KycSubmissionState | null>(null);
  const [storageAvailable, setStorageAvailable] = useState<boolean>(false);
  const [storageMessage, setStorageMessage] = useState<string>(STORAGE_UNAVAILABLE_MESSAGE);

  const [legalName, setLegalName] = useState(currentBusiness?.name || "");
  const [nif, setNif] = useState(currentBusiness?.nif || "");
  const [registrationNumber, setRegistrationNumber] = useState("");
  const [address, setAddress] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [notes, setNotes] = useState("");
  const [rejectionReason, setRejectionReason] = useState("");

  const loadKycStatus = useCallback(async () => {
    if (!currentBusiness?.id || !canAccessKyc) return;
    setLoading(true);
    setError(null);
    try {
      const res = await safeFetchJson<{
        kyc: KycSubmissionState;
        storageAvailable?: boolean;
        storageMessage?: string;
      }>(`/api/kyc/status?businessId=${encodeURIComponent(currentBusiness.id)}`);

      setKyc(res.kyc);
      const isStorageReady = Boolean(res.storageAvailable);
      setStorageAvailable(isStorageReady);
      setStorageMessage(res.storageMessage || STORAGE_UNAVAILABLE_MESSAGE);

      if (res.kyc?.administrativeInfo) {
        setLegalName(res.kyc.administrativeInfo.legalName || currentBusiness.name || "");
        setNif(res.kyc.administrativeInfo.nif || currentBusiness.nif || "");
        setRegistrationNumber(res.kyc.administrativeInfo.registrationNumber || "");
        setAddress(res.kyc.administrativeInfo.address || "");
        setContactEmail(res.kyc.administrativeInfo.contactEmail || "");
        setContactPhone(res.kyc.administrativeInfo.contactPhone || "");
        setNotes(res.kyc.administrativeInfo.notes || "");
      }
    } catch (err: any) {
      setStorageAvailable(false);
      setError(err?.message || "Impossible de charger le dossier KYC.");
    } finally {
      setLoading(false);
    }
  }, [currentBusiness?.id, currentBusiness?.name, currentBusiness?.nif, canAccessKyc]);

  useEffect(() => {
    loadKycStatus();
  }, [loadKycStatus]);

  const handleSubmitAdministrative = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness?.id || !canAccessKyc) return;
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await safeFetchJson<{ kyc: KycSubmissionState }>("/api/kyc/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId: currentBusiness.id,
          administrativeInfo: {
            legalName,
            nif,
            registrationNumber,
            address,
            contactEmail,
            contactPhone,
            notes,
          },
        }),
      });
      setKyc(res.kyc);
      setFeedback("Dossier administratif KYC soumis pour vérification (PENDING_REVIEW).");
    } catch (err: any) {
      setError(err?.message || "Échec de la soumission administrative KYC.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleReview = async (decision: "APPROVE" | "REJECT") => {
    if (!currentBusiness?.id || !isSuperAdmin) return;
    setReviewing(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await safeFetchJson<{ kyc: KycSubmissionState }>(
        `/api/kyc/${encodeURIComponent(currentBusiness.id)}/review`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            decision,
            ...(decision === "REJECT" ? { rejectionReason } : {}),
          }),
        }
      );
      setKyc(res.kyc);
      setFeedback(
        decision === "APPROVE"
          ? "Dossier KYC approuvé et verrouillé."
          : "Dossier KYC rejeté avec motif enregistré."
      );
    } catch (err: any) {
      setError(err?.message || "Échec de la revue KYC.");
    } finally {
      setReviewing(false);
    }
  };

  if (!canAccessKyc) {
    return (
      <div className="glass rounded-2xl p-6 border border-slate-800" id="kyc-compliance-restricted">
        <div className="flex items-center gap-3 text-slate-400">
          <Lock className="w-5 h-5 text-amber-400 shrink-0" />
          <div>
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-200">
              Conformité KYC de l'organisation
            </h4>
            <p className="text-xs text-slate-400 mt-1">
              Accès réservé au propriétaire (OWNER) ou à l'administrateur plateforme (SUPER_ADMIN).
            </p>
          </div>
        </div>
      </div>
    );
  }

  const status: KycStatus = kyc?.status || "NOT_SUBMITTED";
  const isApprovedLocked = status === "APPROVED";

  return (
    <div className="glass rounded-2xl p-6 space-y-6 border border-slate-800" id="kyc-compliance-panel">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <ShieldCheck className="w-5 h-5 text-cyan-400" />
          <div>
            <h4 className="text-xs font-bold text-slate-200 uppercase tracking-widest">
              Conformité & Vérification KYC
            </h4>
            <p className="text-xs text-slate-400 mt-0.5">
              Séparation entre dossier administratif KYC et justificatifs documentaires.
            </p>
          </div>
        </div>
        <span
          className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold uppercase ${
            status === "APPROVED"
              ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
              : status === "PENDING_REVIEW"
                ? "bg-amber-500/15 text-amber-300 border border-amber-500/30"
                : status === "REJECTED"
                  ? "bg-rose-500/15 text-rose-300 border border-rose-500/30"
                  : "bg-slate-800 text-slate-300 border border-slate-700"
          }`}
        >
          {status === "APPROVED" && <CheckCircle2 className="w-3.5 h-3.5" />}
          {status === "REJECTED" && <XCircle className="w-3.5 h-3.5" />}
          Statut KYC : {status}
        </span>
      </div>

      {loading && <div className="text-xs text-slate-400">Chargement du dossier KYC...</div>}

      {error && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-xs">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {feedback && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 text-xs">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{feedback}</span>
        </div>
      )}

      {status === "REJECTED" && kyc?.rejectionReason && (
        <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-xs">
          <strong className="uppercase">Motif du rejet :</strong> {kyc.rejectionReason}
        </div>
      )}

      {/* Section 1: Administrative KYC (works without Firebase Storage) */}
      <form onSubmit={handleSubmitAdministrative} className="space-y-4 border-t border-slate-800/80 pt-4">
        <div className="flex items-center justify-between">
          <h5 className="text-xs font-bold text-slate-300 uppercase tracking-wider flex items-center gap-2">
            <FileCheck2 className="w-4 h-4 text-cyan-400" />
            1. Informations Administratives KYC
          </h5>
          {isApprovedLocked && (
            <span className="text-[11px] text-emerald-300 flex items-center gap-1">
              <Lock className="w-3.5 h-3.5" /> Verrouillé après approbation
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">
              Raison sociale légale *
            </label>
            <input
              value={legalName}
              onChange={(e) => setLegalName(e.target.value)}
              disabled={isApprovedLocked || submitting}
              required
              className="w-full bg-slate-900/60 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">
              NIF / Identifiant fiscal *
            </label>
            <input
              value={nif}
              onChange={(e) => setNif(e.target.value)}
              disabled={isApprovedLocked || submitting}
              required
              className="w-full bg-slate-900/60 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 font-mono disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">
              Numéro d'immatriculation / Patente
            </label>
            <input
              value={registrationNumber}
              onChange={(e) => setRegistrationNumber(e.target.value)}
              disabled={isApprovedLocked || submitting}
              className="w-full bg-slate-900/60 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 font-mono disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">
              Adresse légale
            </label>
            <input
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              disabled={isApprovedLocked || submitting}
              className="w-full bg-slate-900/60 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 disabled:opacity-50"
            />
          </div>
        </div>

        <div>
          <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">
            Observations administratives
          </label>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            disabled={isApprovedLocked || submitting}
            rows={2}
            className="w-full bg-slate-900/60 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 disabled:opacity-50"
          />
        </div>

        <button
          type="submit"
          disabled={isApprovedLocked || submitting}
          className="px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-600 text-slate-950 text-xs font-bold disabled:opacity-50"
        >
          {submitting
            ? "Soumission en cours..."
            : status === "REJECTED"
              ? "Resoumettre le dossier administratif KYC"
              : "Soumettre le dossier administratif KYC"}
        </button>
      </form>

      {/* Section 2: Documentary Evidence (Disabled cleanly when Storage is unavailable) */}
      <div className="space-y-3 border-t border-slate-800/80 pt-4">
        <h5 className="text-xs font-bold text-slate-300 uppercase tracking-wider flex items-center gap-2">
          <UploadCloud className="w-4 h-4 text-cyan-400" />
          2. Justificatifs Documentaires (Stockage Privé)
        </h5>

        {!storageAvailable && (
          <div className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
            <span>{storageMessage || STORAGE_UNAVAILABLE_MESSAGE}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={!storageAvailable || isApprovedLocked}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800 text-slate-200 text-xs font-semibold border border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <UploadCloud className="w-4 h-4" />
            Téléverser un justificatif
          </button>

          <button
            type="button"
            disabled={!storageAvailable || !kyc?.documents?.length}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800 text-slate-200 text-xs font-semibold border border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Download className="w-4 h-4" />
            Télécharger les justificatifs ({kyc?.documents?.length || 0})
          </button>
        </div>

        {(!kyc?.documents || kyc.documents.length === 0) && (
          <p className="text-xs text-slate-500">Aucun document binaire enregistré.</p>
        )}
      </div>

      {/* Section 3: SUPER_ADMIN Review */}
      {isSuperAdmin && status === "PENDING_REVIEW" && (
        <div className="space-y-3 border-t border-slate-800/80 pt-4">
          <h5 className="text-xs font-bold text-slate-300 uppercase tracking-wider">
            3. Décision SUPER_ADMIN
          </h5>
          <input
            value={rejectionReason}
            onChange={(e) => setRejectionReason(e.target.value)}
            placeholder="Motif obligatoire en cas de rejet (min 5 caractères)"
            className="w-full bg-slate-900/60 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100"
          />
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={reviewing}
              onClick={() => handleReview("APPROVE")}
              className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-slate-950 text-xs font-bold disabled:opacity-50"
            >
              Approuver KYC
            </button>
            <button
              type="button"
              disabled={reviewing}
              onClick={() => handleReview("REJECT")}
              className="px-4 py-2 rounded-lg bg-rose-500 hover:bg-rose-600 text-white text-xs font-bold disabled:opacity-50"
            >
              Rejeter KYC
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
