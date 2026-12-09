import crypto from "crypto";
import { FinopsException } from "../../modules/runtime/FinopsException";

export const KYC_SUBMISSIONS_COLLECTION = "kyc_submissions";

export type KycStatus = "NOT_SUBMITTED" | "PENDING_REVIEW" | "APPROVED" | "REJECTED";
export type KycDocumentType = "BUSINESS_REGISTRATION" | "TAX_ID_NIF" | "OWNER_ID" | "PROOF_OF_ADDRESS";

const ALLOWED_DOC_TYPES = new Set<KycDocumentType>([
  "BUSINESS_REGISTRATION",
  "TAX_ID_NIF",
  "OWNER_ID",
  "PROOF_OF_ADDRESS",
]);

const ALLOWED_MIME_TYPES = new Set(["application/pdf", "image/png", "image/jpeg"]);
const MAX_DOC_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

export const KYC_READ_SUBMIT_ROLES = new Set(["OWNER", "SUPER_ADMIN"]);
export const KYC_REVIEW_ROLES = new Set(["SUPER_ADMIN"]);

export interface KycDocumentRecord {
  id: string;
  docType: KycDocumentType;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
  sha256Checksum?: string;
  uploadedAt: string;
  uploadedBy: string;
}

export interface KycAdministrativeInfo {
  legalName: string;
  nif: string;
  registrationNumber?: string;
  address?: string;
  contactEmail?: string;
  contactPhone?: string;
  notes?: string;
}

export interface KycSubmissionRecord {
  id: string;
  business_id: string;
  status: KycStatus;
  mode?: "ADMINISTRATIVE_ONLY" | "DOCUMENTARY";
  administrativeInfo?: KycAdministrativeInfo;
  documents: KycDocumentRecord[];
  submittedAt?: string;
  submittedBy?: string;
  reviewedAt?: string;
  reviewedBy?: string;
  rejectionReason?: string;
  updatedAt: string;
}

export function detectMagicByteMimeType(buffer: Buffer): "application/pdf" | "image/png" | "image/jpeg" | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  // PDF: %PDF-
  if (
    buffer.length >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return "application/pdf";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  return null;
}

function sanitizeKycFileName(rawName: unknown): string {
  const base = String(rawName || "").trim().split(/[\\/]/).pop() || "";
  const safe = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safe || safe.includes("..") || safe.length > 150) {
    throw new FinopsException("INVALID_KYC_FILE_NAME", "Nom de fichier KYC invalide.");
  }
  return safe;
}

function assertSafeStoragePath(storagePath: string, businessId: string): string {
  const clean = String(storagePath || "").trim();
  const expectedPrefix = `kyc/${businessId}/`;
  if (
    !clean ||
    clean.includes("..") ||
    clean.includes("\\") ||
    clean.includes("//") ||
    clean.includes("%") ||
    clean.includes("\0") ||
    !clean.startsWith(expectedPrefix)
  ) {
    throw new FinopsException(
      "INVALID_KYC_STORAGE_PATH",
      `Le chemin de stockage KYC doit être strictement isolé sous '${expectedPrefix}'.`
    );
  }
  return clean;
}

export class KycService {
  public static buildDocId(businessId: string): string {
    const safeBiz = String(businessId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
    return `kyc_${safeBiz}`;
  }

  public static async getKycStatus(params: {
    adminDb: any;
    businessId: string;
    actorRole?: string;
    isSuperAdmin?: boolean;
  }): Promise<KycSubmissionRecord> {
    const effectiveRole = params.isSuperAdmin
      ? "SUPER_ADMIN"
      : String(params.actorRole || "").trim().toUpperCase();
    if (!KYC_READ_SUBMIT_ROLES.has(effectiveRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle '${effectiveRole || "UNASSIGNED"}' ne peut pas consulter les documents KYC.`
      );
    }

    const cleanBiz = String(params.businessId || "").trim();
    if (!cleanBiz) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "businessId requis.");
    }

    const docRef = params.adminDb.collection(KYC_SUBMISSIONS_COLLECTION).doc(KycService.buildDocId(cleanBiz));
    const snap = await docRef.get();
    if (!snap?.exists) {
      return {
        id: KycService.buildDocId(cleanBiz),
        business_id: cleanBiz,
        status: "NOT_SUBMITTED",
        documents: [],
        updatedAt: new Date().toISOString(),
      };
    }
    return { id: snap.id, ...snap.data() };
  }

  public static async submitKycDocuments(params: {
    adminDb: any;
    businessId: string;
    actorUid: string;
    actorEmail?: string;
    actorRole?: string;
    isSuperAdmin?: boolean;
    documents: Array<{
      docType: unknown;
      fileName: unknown;
      mimeType: unknown;
      sizeBytes: unknown;
      storagePath: unknown;
      sha256Checksum?: unknown;
    }>;
    nowMs?: number;
  }): Promise<KycSubmissionRecord> {
    const effectiveRole = params.isSuperAdmin
      ? "SUPER_ADMIN"
      : String(params.actorRole || "").trim().toUpperCase();
    if (!KYC_READ_SUBMIT_ROLES.has(effectiveRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Seul OWNER ou SUPER_ADMIN peut soumettre un dossier KYC.`
      );
    }

    const cleanBiz = String(params.businessId || "").trim();
    if (!cleanBiz) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "businessId requis.");
    }

    if (!Array.isArray(params.documents) || params.documents.length === 0) {
      throw new FinopsException("KYC_DOCUMENTS_REQUIRED", "Au moins un document KYC est requis.");
    }

    const serverIso = new Date(params.nowMs || Date.now()).toISOString();
    const validatedDocs: KycDocumentRecord[] = params.documents.map((raw) => {
      const docType = String(raw?.docType || "").trim().toUpperCase() as KycDocumentType;
      if (!ALLOWED_DOC_TYPES.has(docType)) {
        throw new FinopsException("INVALID_KYC_DOC_TYPE", `Type de document KYC invalide : '${docType}'.`);
      }

      const fileName = String(raw?.fileName || "").trim();
      if (!fileName || fileName.length > 180) {
        throw new FinopsException("INVALID_KYC_FILE_NAME", "Nom de fichier KYC invalide.");
      }

      const mimeType = String(raw?.mimeType || "").trim().toLowerCase();
      if (!ALLOWED_MIME_TYPES.has(mimeType)) {
        throw new FinopsException("INVALID_KYC_MIME_TYPE", `Format MIME non autorisé : '${mimeType}'.`);
      }

      const sizeBytes = Number(raw?.sizeBytes);
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_DOC_SIZE_BYTES) {
        throw new FinopsException("INVALID_KYC_FILE_SIZE", "Taille de fichier KYC invalide (max 10 Mo).");
      }

      const storagePath = assertSafeStoragePath(String(raw?.storagePath || ""), cleanBiz);
      const docId = `kycdoc_${crypto.randomBytes(8).toString("hex")}`;

      return {
        id: docId,
        docType,
        fileName,
        mimeType,
        sizeBytes,
        storagePath,
        ...(typeof raw?.sha256Checksum === "string" && raw.sha256Checksum.trim()
          ? { sha256Checksum: raw.sha256Checksum.trim() }
          : {}),
        uploadedAt: serverIso,
        uploadedBy: params.actorUid,
      };
    });

    const docRef = params.adminDb.collection(KYC_SUBMISSIONS_COLLECTION).doc(KycService.buildDocId(cleanBiz));

    return params.adminDb.runTransaction(async (tx: any) => {
      const existingSnap = await tx.get(docRef);
      const currentStatus: KycStatus = existingSnap?.exists ? existingSnap.data()?.status : "NOT_SUBMITTED";
      if (currentStatus === "APPROVED") {
        throw new FinopsException(
          "KYC_ALREADY_APPROVED",
          "Le dossier KYC est déjà approuvé et ne peut être écrasé."
        );
      }

      const record: KycSubmissionRecord = {
        id: docRef.id,
        business_id: cleanBiz,
        status: "PENDING_REVIEW",
        documents: validatedDocs,
        submittedAt: serverIso,
        submittedBy: params.actorUid,
        updatedAt: serverIso,
      };

      tx.set(docRef, record, { merge: true });
      tx.set(
        params.adminDb.collection("businesses").doc(cleanBiz),
        { kycStatus: "PENDING_REVIEW", kycUpdatedAt: serverIso },
        { merge: true }
      );

      const auditRef = params.adminDb.collection("forensic_logs").doc();
      tx.set(auditRef, {
        timestamp: serverIso,
        actorId: params.actorUid,
        userId: params.actorUid,
        userName: params.actorEmail || params.actorUid,
        userRole: effectiveRole,
        userEmail: params.actorEmail || null,
        business_id: cleanBiz,
        action: "KYC_SUBMITTED",
        beforeState: JSON.stringify({ status: currentStatus }),
        afterState: JSON.stringify({ status: "PENDING_REVIEW", documentCount: validatedDocs.length }),
        details: `Soumission KYC (${validatedDocs.length} document(s)) pour ${cleanBiz}.`,
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK",
      });

      return record;
    });
  }

  /**
   * Submits or resubmits administrative KYC information without requiring binary Firebase Storage.
   * Preserves RBAC, tenant isolation, approval lock, and atomic KYC_SUBMITTED forensic audit logging.
   */
  public static async submitAdministrativeKyc(params: {
    adminDb: any;
    businessId: string;
    actorUid: string;
    actorEmail?: string;
    actorRole?: string;
    isSuperAdmin?: boolean;
    administrativeInfo: Partial<KycAdministrativeInfo>;
    nowMs?: number;
  }): Promise<KycSubmissionRecord> {
    const effectiveRole = params.isSuperAdmin
      ? "SUPER_ADMIN"
      : String(params.actorRole || "").trim().toUpperCase();
    if (!KYC_READ_SUBMIT_ROLES.has(effectiveRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        "Seul OWNER ou SUPER_ADMIN peut soumettre un dossier KYC."
      );
    }

    const cleanBiz = String(params.businessId || "").trim();
    if (!cleanBiz) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "businessId requis.");
    }

    const legalName = String(params.administrativeInfo?.legalName || "").trim();
    const nif = String(params.administrativeInfo?.nif || "").trim();
    if (legalName.length < 2 || nif.length < 2) {
      throw new FinopsException(
        "INVALID_KYC_ADMIN_INFO",
        "Les informations administratives KYC (raison sociale et NIF) sont requises."
      );
    }

    const sanitizedInfo: KycAdministrativeInfo = {
      legalName: legalName.slice(0, 180),
      nif: nif.slice(0, 64),
      ...(params.administrativeInfo?.registrationNumber
        ? { registrationNumber: String(params.administrativeInfo.registrationNumber).trim().slice(0, 80) }
        : {}),
      ...(params.administrativeInfo?.address
        ? { address: String(params.administrativeInfo.address).trim().slice(0, 240) }
        : {}),
      ...(params.administrativeInfo?.contactEmail
        ? { contactEmail: String(params.administrativeInfo.contactEmail).trim().slice(0, 140) }
        : {}),
      ...(params.administrativeInfo?.contactPhone
        ? { contactPhone: String(params.administrativeInfo.contactPhone).trim().slice(0, 40) }
        : {}),
      ...(params.administrativeInfo?.notes
        ? { notes: String(params.administrativeInfo.notes).trim().slice(0, 500) }
        : {}),
    };

    const serverIso = new Date(params.nowMs || Date.now()).toISOString();
    const docRef = params.adminDb.collection(KYC_SUBMISSIONS_COLLECTION).doc(KycService.buildDocId(cleanBiz));

    return params.adminDb.runTransaction(async (tx: any) => {
      const existingSnap = await tx.get(docRef);
      const currentStatus: KycStatus = existingSnap?.exists ? existingSnap.data()?.status : "NOT_SUBMITTED";
      if (currentStatus === "APPROVED") {
        throw new FinopsException(
          "KYC_ALREADY_APPROVED",
          "Le dossier KYC est déjà approuvé et ne peut être écrasé."
        );
      }

      const existingDocs: KycDocumentRecord[] =
        existingSnap?.exists && Array.isArray(existingSnap.data()?.documents)
          ? existingSnap.data().documents
          : [];

      const record: KycSubmissionRecord = {
        id: docRef.id,
        business_id: cleanBiz,
        status: "PENDING_REVIEW",
        mode: existingDocs.length > 0 ? "DOCUMENTARY" : "ADMINISTRATIVE_ONLY",
        administrativeInfo: sanitizedInfo,
        documents: existingDocs,
        submittedAt: serverIso,
        submittedBy: params.actorUid,
        rejectionReason: "",
        updatedAt: serverIso,
      };

      tx.set(docRef, record, { merge: true });
      tx.set(
        params.adminDb.collection("businesses").doc(cleanBiz),
        { kycStatus: "PENDING_REVIEW", kycUpdatedAt: serverIso },
        { merge: true }
      );

      const auditRef = params.adminDb.collection("forensic_logs").doc();
      tx.set(auditRef, {
        timestamp: serverIso,
        actorId: params.actorUid,
        userId: params.actorUid,
        userName: params.actorEmail || params.actorUid,
        userRole: effectiveRole,
        userEmail: params.actorEmail || null,
        business_id: cleanBiz,
        action: "KYC_SUBMITTED",
        beforeState: JSON.stringify({ status: currentStatus }),
        afterState: JSON.stringify({
          status: "PENDING_REVIEW",
          mode: record.mode,
          documentCount: existingDocs.length,
        }),
        details: `Soumission administrative KYC (${record.mode}) pour ${cleanBiz}.`,
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK",
      });

      return record;
    });
  }

  public static async reviewKycSubmission(params: {
    adminDb: any;
    businessId: string;
    decision: "APPROVE" | "REJECT";
    rejectionReason?: string;
    actorUid: string;
    actorEmail?: string;
    isSuperAdmin?: boolean;
    nowMs?: number;
  }): Promise<KycSubmissionRecord> {
    if (!params.isSuperAdmin) {
      throw new FinopsException(
        "FORBIDDEN_SUPER_ADMIN_ONLY",
        "Seul un SUPER_ADMIN peut approuver ou rejeter un dossier KYC."
      );
    }

    const cleanBiz = String(params.businessId || "").trim();
    if (!cleanBiz) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "businessId requis.");
    }

    const decision = String(params.decision || "").trim().toUpperCase();
    if (decision !== "APPROVE" && decision !== "REJECT") {
      throw new FinopsException("INVALID_KYC_DECISION", "Décision KYC invalide (APPROVE ou REJECT).");
    }

    const cleanReason = String(params.rejectionReason || "").trim();
    if (decision === "REJECT" && cleanReason.length < 5) {
      throw new FinopsException(
        "KYC_REJECTION_REASON_REQUIRED",
        "Un motif de rejet explicite (minimum 5 caractères) est requis."
      );
    }

    const serverIso = new Date(params.nowMs || Date.now()).toISOString();
    const docRef = params.adminDb.collection(KYC_SUBMISSIONS_COLLECTION).doc(KycService.buildDocId(cleanBiz));

    return params.adminDb.runTransaction(async (tx: any) => {
      const existingSnap = await tx.get(docRef);
      if (!existingSnap?.exists) {
        throw new FinopsException("KYC_NOT_FOUND", "Aucun dossier KYC soumis pour cette organisation.");
      }

      const existing = existingSnap.data() as KycSubmissionRecord;
      if (existing.status !== "PENDING_REVIEW") {
        throw new FinopsException(
          "INVALID_KYC_TRANSITION",
          `Transition impossible depuis le statut '${existing.status}'.`
        );
      }

      const nextStatus: KycStatus = decision === "APPROVE" ? "APPROVED" : "REJECTED";
      const updated: KycSubmissionRecord = {
        ...existing,
        id: docRef.id,
        business_id: cleanBiz,
        status: nextStatus,
        reviewedAt: serverIso,
        reviewedBy: params.actorUid,
        ...(decision === "REJECT" ? { rejectionReason: cleanReason } : { rejectionReason: "" }),
        updatedAt: serverIso,
      };

      tx.set(docRef, updated, { merge: true });
      tx.set(
        params.adminDb.collection("businesses").doc(cleanBiz),
        { kycStatus: nextStatus, kycUpdatedAt: serverIso },
        { merge: true }
      );

      const auditRef = params.adminDb.collection("forensic_logs").doc();
      tx.set(auditRef, {
        timestamp: serverIso,
        actorId: params.actorUid,
        userId: params.actorUid,
        userName: params.actorEmail || params.actorUid,
        userRole: "SUPER_ADMIN",
        userEmail: params.actorEmail || null,
        business_id: cleanBiz,
        action: decision === "APPROVE" ? "KYC_APPROVED" : "KYC_REJECTED",
        beforeState: JSON.stringify({ status: existing.status }),
        afterState: JSON.stringify({ status: nextStatus, ...(decision === "REJECT" ? { rejectionReason: cleanReason } : {}) }),
        details:
          decision === "APPROVE"
            ? `Dossier KYC approuvé pour ${cleanBiz}.`
            : `Dossier KYC rejeté pour ${cleanBiz} : ${cleanReason}`,
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK",
      });

      return updated;
    });
  }

  public static async getAuthorizedKycDocument(params: {
    adminDb: any;
    businessId: string;
    docId: string;
    actorUid: string;
    actorEmail?: string;
    actorRole?: string;
    isSuperAdmin?: boolean;
    nowMs?: number;
  }): Promise<KycDocumentRecord> {
    const submission = await KycService.getKycStatus({
      adminDb: params.adminDb,
      businessId: params.businessId,
      actorRole: params.actorRole,
      isSuperAdmin: params.isSuperAdmin,
    });

    const found = (submission.documents || []).find((d) => d.id === params.docId);
    if (!found) {
      throw new FinopsException("KYC_DOCUMENT_NOT_FOUND", "Document KYC introuvable dans ce tenant.");
    }

    const effectiveRole = params.isSuperAdmin
      ? "SUPER_ADMIN"
      : String(params.actorRole || "").trim().toUpperCase();
    try {
      const auditRef = await params.adminDb.collection("forensic_logs").add({
        timestamp: new Date(params.nowMs || Date.now()).toISOString(),
        actorId: params.actorUid,
        userId: params.actorUid,
        userName: params.actorEmail || params.actorUid,
        userRole: effectiveRole,
        userEmail: params.actorEmail || null,
        business_id: params.businessId,
        action: "KYC_DOCUMENT_ACCESSED",
        beforeState: "N/A",
        afterState: JSON.stringify({ docId: found.id, docType: found.docType }),
        details: `Consultation document KYC ${found.docType} (${found.id}).`,
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK",
      });
      if (!auditRef?.id) {
        throw new Error("Missing forensic audit ID");
      }
    } catch {
      throw new FinopsException(
        "AUDIT_LOG_FAILED",
        "Consultation refusée : l'enregistrement de la piste d'audit KYC a échoué."
      );
    }

    return found;
  }

  /**
   * Uploads a binary KYC document into private tenant-isolated Storage after magic-byte signature verification,
   * updates kyc_submissions atomically, and writes a mandatory KYC_DOCUMENT_UPLOADED forensic audit log.
   */
  public static async uploadKycBinaryDocument(params: {
    adminDb: any;
    storageBucket: any;
    storageAvailable?: boolean;
    onStorageError?: () => void;
    businessId: string;
    actorUid: string;
    actorEmail?: string;
    actorRole?: string;
    isSuperAdmin?: boolean;
    docType: unknown;
    fileName: unknown;
    declaredMimeType?: unknown;
    contentBase64: unknown;
    nowMs?: number;
  }): Promise<{ submission: KycSubmissionRecord; document: KycDocumentRecord }> {
    const effectiveRole = params.isSuperAdmin
      ? "SUPER_ADMIN"
      : String(params.actorRole || "").trim().toUpperCase();
    if (!KYC_READ_SUBMIT_ROLES.has(effectiveRole)) {
      throw new FinopsException("FORBIDDEN_ROLE", "Seul OWNER ou SUPER_ADMIN peut téléverser un document KYC.");
    }

    const cleanBiz = String(params.businessId || "").trim();
    if (!cleanBiz) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "businessId requis.");
    }

    const docType = String(params.docType || "").trim().toUpperCase() as KycDocumentType;
    if (!ALLOWED_DOC_TYPES.has(docType)) {
      throw new FinopsException("INVALID_KYC_DOC_TYPE", `Type de document KYC invalide : '${docType}'.`);
    }

    const safeFileName = sanitizeKycFileName(params.fileName);
    const b64Raw = String(params.contentBase64 || "").trim();
    const b64Clean = b64Raw.includes(",") ? b64Raw.split(",").pop() || "" : b64Raw;
    if (!b64Clean) {
      throw new FinopsException("INVALID_KYC_BINARY", "Contenu binaire du document KYC manquant.");
    }

    const buffer = Buffer.from(b64Clean, "base64");
    if (!buffer || buffer.length <= 0 || buffer.length > MAX_DOC_SIZE_BYTES) {
      throw new FinopsException("INVALID_KYC_FILE_SIZE", "Taille de fichier KYC invalide (max 10 Mo).");
    }

    const actualMimeType = detectMagicByteMimeType(buffer);
    if (!actualMimeType) {
      throw new FinopsException(
        "INVALID_KYC_BINARY_SIGNATURE",
        "Signature binaire non autorisée : seuls les fichiers réels PDF, PNG et JPEG sont acceptés."
      );
    }

    if (params.declaredMimeType) {
      const declared = String(params.declaredMimeType).trim().toLowerCase();
      if (declared && declared !== actualMimeType) {
        throw new FinopsException(
          "KYC_MIME_SPOOF_DETECTED",
          `Type MIME déclaré (${declared}) incompatible avec la signature réelle du fichier (${actualMimeType}).`
        );
      }
    }

    if (!params.storageBucket || params.storageAvailable === false) {
      throw new FinopsException(
        "KYC_STORAGE_UNAVAILABLE",
        "Le dépôt de documents KYC est temporairement indisponible. Les opérations administratives restent accessibles."
      );
    }

    const serverIso = new Date(params.nowMs || Date.now()).toISOString();
    const docId = `kycdoc_${crypto.randomBytes(8).toString("hex")}`;
    const storagePath = assertSafeStoragePath(`kyc/${cleanBiz}/${docId}_${safeFileName}`, cleanBiz);
    const sha256Checksum = crypto.createHash("sha256").update(buffer).digest("hex");

    const docRef = params.adminDb.collection(KYC_SUBMISSIONS_COLLECTION).doc(KycService.buildDocId(cleanBiz));
    const existingSnap = await docRef.get();
    if (existingSnap?.exists && existingSnap.data()?.status === "APPROVED") {
      throw new FinopsException("KYC_ALREADY_APPROVED", "Le dossier KYC est déjà approuvé.");
    }

    // Store binary in private Firebase Storage
    try {
      await params.storageBucket.file(storagePath).save(buffer, {
        contentType: actualMimeType,
        resumable: false,
        metadata: {
          metadata: {
            business_id: cleanBiz,
            docId,
            docType,
            uploadedBy: params.actorUid,
            sha256Checksum,
          },
        },
      });
    } catch {
      params.onStorageError?.();
      throw new FinopsException(
        "KYC_STORAGE_UNAVAILABLE",
        "Le dépôt de documents KYC est temporairement indisponible. Les opérations administratives restent accessibles."
      );
    }

    const newDoc: KycDocumentRecord = {
      id: docId,
      docType,
      fileName: safeFileName,
      mimeType: actualMimeType,
      sizeBytes: buffer.length,
      storagePath,
      sha256Checksum,
      uploadedAt: serverIso,
      uploadedBy: params.actorUid,
    };

    const submission = await params.adminDb.runTransaction(async (tx: any) => {
      const snap = await tx.get(docRef);
      const prevStatus: KycStatus = snap?.exists ? snap.data()?.status : "NOT_SUBMITTED";
      if (prevStatus === "APPROVED") {
        throw new FinopsException("KYC_ALREADY_APPROVED", "Le dossier KYC est déjà approuvé.");
      }
      const prevDocs: KycDocumentRecord[] = snap?.exists && Array.isArray(snap.data()?.documents)
        ? snap.data().documents.filter((d: KycDocumentRecord) => d.docType !== docType)
        : [];
      const nextDocs = [...prevDocs, newDoc];

      const record: KycSubmissionRecord = {
        id: docRef.id,
        business_id: cleanBiz,
        status: "PENDING_REVIEW",
        documents: nextDocs,
        submittedAt: serverIso,
        submittedBy: params.actorUid,
        updatedAt: serverIso,
      };

      tx.set(docRef, record, { merge: true });
      tx.set(
        params.adminDb.collection("businesses").doc(cleanBiz),
        { kycStatus: "PENDING_REVIEW", kycUpdatedAt: serverIso },
        { merge: true }
      );

      const auditRef = params.adminDb.collection("forensic_logs").doc();
      tx.set(auditRef, {
        timestamp: serverIso,
        actorId: params.actorUid,
        userId: params.actorUid,
        userName: params.actorEmail || params.actorUid,
        userRole: effectiveRole,
        userEmail: params.actorEmail || null,
        business_id: cleanBiz,
        action: "KYC_DOCUMENT_UPLOADED",
        beforeState: JSON.stringify({ status: prevStatus }),
        afterState: JSON.stringify({ status: "PENDING_REVIEW", docId, docType, sha256Checksum }),
        details: `Téléversement binaire KYC ${docType} (${actualMimeType}, ${buffer.length} octets).`,
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK",
      });

      return record;
    });

    return { submission, document: newDoc };
  }

  /**
   * Downloads a private binary KYC document after verifying authorization, tenant isolation,
   * and persisting a mandatory KYC_DOCUMENT_DOWNLOADED forensic audit log BEFORE returning bytes.
   */
  public static async downloadKycBinaryDocument(params: {
    adminDb: any;
    storageBucket: any;
    storageAvailable?: boolean;
    onStorageError?: () => void;
    businessId: string;
    docId: string;
    actorUid: string;
    actorEmail?: string;
    actorRole?: string;
    isSuperAdmin?: boolean;
    nowMs?: number;
  }): Promise<{ document: KycDocumentRecord; buffer: Buffer }> {
    const submission = await KycService.getKycStatus({
      adminDb: params.adminDb,
      businessId: params.businessId,
      actorRole: params.actorRole,
      isSuperAdmin: params.isSuperAdmin,
    });

    const found = (submission.documents || []).find((d) => d.id === params.docId);
    if (!found) {
      throw new FinopsException("KYC_DOCUMENT_NOT_FOUND", "Document KYC introuvable dans ce tenant.");
    }

    assertSafeStoragePath(found.storagePath, params.businessId);
    if (!params.storageBucket || params.storageAvailable === false) {
      throw new FinopsException(
        "KYC_STORAGE_UNAVAILABLE",
        "Le téléchargement de documents KYC est temporairement indisponible. Les opérations administratives restent accessibles."
      );
    }

    const effectiveRole = params.isSuperAdmin
      ? "SUPER_ADMIN"
      : String(params.actorRole || "").trim().toUpperCase();

    let buffer: Buffer;
    try {
      const [downloaded] = await params.storageBucket.file(found.storagePath).download();
      buffer = downloaded;
    } catch {
      params.onStorageError?.();
      throw new FinopsException(
        "KYC_STORAGE_UNAVAILABLE",
        "Le téléchargement de documents KYC est temporairement indisponible. Les opérations administratives restent accessibles."
      );
    }

    try {
      const auditRef = await params.adminDb.collection("forensic_logs").add({
        timestamp: new Date(params.nowMs || Date.now()).toISOString(),
        actorId: params.actorUid,
        userId: params.actorUid,
        userName: params.actorEmail || params.actorUid,
        userRole: effectiveRole,
        userEmail: params.actorEmail || null,
        business_id: params.businessId,
        action: "KYC_DOCUMENT_DOWNLOADED",
        beforeState: "N/A",
        afterState: JSON.stringify({ docId: found.id, docType: found.docType }),
        details: `Téléchargement binaire document KYC ${found.docType} (${found.id}).`,
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK",
      });
      if (!auditRef?.id) {
        throw new Error("Missing forensic audit ID");
      }
    } catch {
      throw new FinopsException(
        "AUDIT_LOG_FAILED",
        "Téléchargement refusé : l'enregistrement de la piste d'audit KYC a échoué."
      );
    }

    return { document: found, buffer };
  }
}
