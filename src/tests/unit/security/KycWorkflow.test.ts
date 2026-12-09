import { describe, it, expect } from "vitest";
import { KycService, KYC_SUBMISSIONS_COLLECTION, detectMagicByteMimeType } from "../../../services/kyc/KycService";

function createKycMockAdminDb() {
  const kycStore = new Map<string, any>();
  const businesses = new Map<string, any>();
  const auditLogs: any[] = [];

  const adminDb = {
    collection: (name: string) => ({
      doc: (id?: string) => {
        const docId = id || `auto_${Date.now()}`;
        return {
          __collection: name,
          __id: docId,
          id: docId,
          get: async () => {
            const store = name === KYC_SUBMISSIONS_COLLECTION ? kycStore : businesses;
            const d = store.get(docId);
            return { exists: Boolean(d), id: docId, data: () => d };
          },
          add: async (data: any) => {
            auditLogs.push(data);
            return { id: `audit_${auditLogs.length}` };
          },
        };
      },
      add: async (data: any) => {
        auditLogs.push(data);
        return { id: `audit_${auditLogs.length}` };
      },
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const tx = {
        get: async (ref: any) => {
          const store = ref.__collection === KYC_SUBMISSIONS_COLLECTION ? kycStore : businesses;
          const d = store.get(ref.__id);
          return { exists: Boolean(d), id: ref.__id, data: () => d };
        },
        set: (ref: any, data: any) => {
          if (ref.__collection === KYC_SUBMISSIONS_COLLECTION) {
            kycStore.set(ref.__id, data);
          } else if (ref.__collection === "businesses") {
            businesses.set(ref.__id, { ...(businesses.get(ref.__id) || {}), ...data });
          } else if (ref.__collection === "forensic_logs") {
            auditLogs.push(data);
          }
        },
      };
      return fn(tx);
    },
  };

  const storageFiles = new Map<string, Buffer>();
  const storageBucket = {
    file: (path: string) => ({
      save: async (buf: Buffer) => {
        storageFiles.set(path, buf);
      },
      download: async () => {
        const b = storageFiles.get(path);
        if (!b) throw new Error("Object not found in mock bucket");
        return [b];
      },
    }),
  };

  return { adminDb, kycStore, businesses, auditLogs, storageBucket, storageFiles };
}

describe("LOT C — Documentary KYC Workflow, Tenant Isolation & Security", () => {
  const validDocs = [
    {
      docType: "BUSINESS_REGISTRATION",
      fileName: "patente.pdf",
      mimeType: "application/pdf",
      sizeBytes: 204800,
      storagePath: "kyc/biz-A/patente.pdf",
    },
    {
      docType: "OWNER_ID",
      fileName: "cin.png",
      mimeType: "image/png",
      sizeBytes: 102400,
      storagePath: "kyc/biz-A/cin.png",
    },
  ];

  it("allows OWNER to submit valid KYC documents and records KYC_SUBMITTED forensic audit", async () => {
    const { adminDb, businesses, auditLogs } = createKycMockAdminDb();
    const res = await KycService.submitKycDocuments({
      adminDb,
      businessId: "biz-A",
      actorUid: "owner-1",
      actorRole: "OWNER",
      documents: validDocs,
    });

    expect(res.status).toBe("PENDING_REVIEW");
    expect(res.documents).toHaveLength(2);
    expect(businesses.get("biz-A")?.kycStatus).toBe("PENDING_REVIEW");
    expect(auditLogs[0].action).toBe("KYC_SUBMITTED");
  });

  it("blocks path traversal, cross-tenant storage paths, forbidden MIME types, and oversized files", async () => {
    const { adminDb } = createKycMockAdminDb();

    await expect(
      KycService.submitKycDocuments({
        adminDb,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        documents: [{ ...validDocs[0], storagePath: "kyc/biz-B/secret.pdf" }],
      })
    ).rejects.toMatchObject({ code: "INVALID_KYC_STORAGE_PATH" });

    await expect(
      KycService.submitKycDocuments({
        adminDb,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        documents: [{ ...validDocs[0], storagePath: "kyc/biz-A/../biz-B/secret.pdf" }],
      })
    ).rejects.toMatchObject({ code: "INVALID_KYC_STORAGE_PATH" });

    await expect(
      KycService.submitKycDocuments({
        adminDb,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        documents: [{ ...validDocs[0], storagePath: "kyc/biz-A/%2e%2e/biz-B/secret.pdf" }],
      })
    ).rejects.toMatchObject({ code: "INVALID_KYC_STORAGE_PATH" });

    await expect(
      KycService.submitKycDocuments({
        adminDb,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        documents: [{ ...validDocs[0], storagePath: "kyc/biz-A//secret.pdf" }],
      })
    ).rejects.toMatchObject({ code: "INVALID_KYC_STORAGE_PATH" });

    await expect(
      KycService.submitKycDocuments({
        adminDb,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        documents: [{ ...validDocs[0], mimeType: "application/x-msdownload" }],
      })
    ).rejects.toMatchObject({ code: "INVALID_KYC_MIME_TYPE" });

    await expect(
      KycService.submitKycDocuments({
        adminDb,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        documents: [{ ...validDocs[0], sizeBytes: 15 * 1024 * 1024 }],
      })
    ).rejects.toMatchObject({ code: "INVALID_KYC_FILE_SIZE" });
  });

  it("denies MANAGER, AUDITOR, Tellers, and unknown roles from reading or submitting KYC", async () => {
    const { adminDb } = createKycMockAdminDb();
    for (const role of ["MANAGER", "AUDITOR", "ACCOUNTANT", "MASTER_HEAD_TELLER", "HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "UNKNOWN"]) {
      await expect(
        KycService.getKycStatus({ adminDb, businessId: "biz-A", actorRole: role })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
      await expect(
        KycService.submitKycDocuments({ adminDb, businessId: "biz-A", actorUid: "u-1", actorRole: role, documents: validDocs })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
    }
  });

  it("prevents OWNER from self-approving KYC and allows SUPER_ADMIN to approve or reject with reason", async () => {
    const { adminDb, businesses, auditLogs } = createKycMockAdminDb();
    await KycService.submitKycDocuments({
      adminDb,
      businessId: "biz-A",
      actorUid: "owner-1",
      actorRole: "OWNER",
      documents: validDocs,
    });

    // OWNER cannot self-approve
    await expect(
      KycService.reviewKycSubmission({
        adminDb,
        businessId: "biz-A",
        decision: "APPROVE",
        actorUid: "owner-1",
        isSuperAdmin: false,
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_SUPER_ADMIN_ONLY" });

    // SUPER_ADMIN reject requires explicit reason
    await expect(
      KycService.reviewKycSubmission({
        adminDb,
        businessId: "biz-A",
        decision: "REJECT",
        rejectionReason: "no",
        actorUid: "sa-1",
        isSuperAdmin: true,
      })
    ).rejects.toMatchObject({ code: "KYC_REJECTION_REASON_REQUIRED" });

    const rejected = await KycService.reviewKycSubmission({
      adminDb,
      businessId: "biz-A",
      decision: "REJECT",
      rejectionReason: "Document NIF illisible",
      actorUid: "sa-1",
      isSuperAdmin: true,
    });
    expect(rejected.status).toBe("REJECTED");
    expect(businesses.get("biz-A")?.kycStatus).toBe("REJECTED");

    // OWNER resubmits, SUPER_ADMIN approves, then cannot overwrite APPROVED
    await KycService.submitKycDocuments({
      adminDb,
      businessId: "biz-A",
      actorUid: "owner-1",
      actorRole: "OWNER",
      documents: validDocs,
    });
    const approved = await KycService.reviewKycSubmission({
      adminDb,
      businessId: "biz-A",
      decision: "APPROVE",
      actorUid: "sa-1",
      isSuperAdmin: true,
    });
    expect(approved.status).toBe("APPROVED");
    expect(auditLogs.some((l) => l.action === "KYC_APPROVED")).toBe(true);

    await expect(
      KycService.submitKycDocuments({
        adminDb,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        documents: validDocs,
      })
    ).rejects.toMatchObject({ code: "KYC_ALREADY_APPROVED" });
  });

  it("logs KYC_DOCUMENT_ACCESSED on authorized document retrieval and blocks unauthorized access", async () => {
    const { adminDb, auditLogs } = createKycMockAdminDb();
    const submitted = await KycService.submitKycDocuments({
      adminDb,
      businessId: "biz-A",
      actorUid: "owner-1",
      actorRole: "OWNER",
      documents: validDocs,
    });

    const doc = await KycService.getAuthorizedKycDocument({
      adminDb,
      businessId: "biz-A",
      docId: submitted.documents[0].id,
      actorUid: "owner-1",
      actorRole: "OWNER",
    });
    expect(doc.fileName).toBe("patente.pdf");
    expect(auditLogs.some((l) => l.action === "KYC_DOCUMENT_ACCESSED")).toBe(true);

    await expect(
      KycService.getAuthorizedKycDocument({
        adminDb,
        businessId: "biz-A",
        docId: "nonexistent",
        actorUid: "owner-1",
        actorRole: "OWNER",
      })
    ).rejects.toMatchObject({ code: "KYC_DOCUMENT_NOT_FOUND" });
  });

  it("verifies real magic bytes (PDF/PNG/JPEG), rejects spoofed executables, and blocks binary download if audit fails", async () => {
    const pdfBuf = Buffer.from("%PDF-1.4\n%fake-pdf-body", "utf8");
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const exeBuf = Buffer.from("MZ\x90\x00fake-exe", "utf8");

    expect(detectMagicByteMimeType(pdfBuf)).toBe("application/pdf");
    expect(detectMagicByteMimeType(pngBuf)).toBe("image/png");
    expect(detectMagicByteMimeType(exeBuf)).toBeNull();

    const { adminDb, storageBucket, storageFiles, auditLogs } = createKycMockAdminDb();

    // Reject spoofed exe pretending to be application/pdf
    await expect(
      KycService.uploadKycBinaryDocument({
        adminDb,
        storageBucket,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        docType: "BUSINESS_REGISTRATION",
        fileName: "malware.pdf",
        declaredMimeType: "application/pdf",
        contentBase64: exeBuf.toString("base64"),
      })
    ).rejects.toMatchObject({ code: "INVALID_KYC_BINARY_SIGNATURE" });

    // Reject MIME mismatch (PNG bytes declared as PDF)
    await expect(
      KycService.uploadKycBinaryDocument({
        adminDb,
        storageBucket,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        docType: "BUSINESS_REGISTRATION",
        fileName: "mismatch.pdf",
        declaredMimeType: "application/pdf",
        contentBase64: pngBuf.toString("base64"),
      })
    ).rejects.toMatchObject({ code: "KYC_MIME_SPOOF_DETECTED" });

    // Valid PDF upload + download
    const up = await KycService.uploadKycBinaryDocument({
      adminDb,
      storageBucket,
      businessId: "biz-A",
      actorUid: "owner-1",
      actorRole: "OWNER",
      docType: "BUSINESS_REGISTRATION",
      fileName: "patente.pdf",
      declaredMimeType: "application/pdf",
      contentBase64: pdfBuf.toString("base64"),
    });
    expect(storageFiles.has(up.document.storagePath)).toBe(true);
    expect(auditLogs.some((l) => l.action === "KYC_DOCUMENT_UPLOADED")).toBe(true);

    const dl = await KycService.downloadKycBinaryDocument({
      adminDb,
      storageBucket,
      businessId: "biz-A",
      docId: up.document.id,
      actorUid: "owner-1",
      actorRole: "OWNER",
    });
    expect(dl.buffer.equals(pdfBuf)).toBe(true);
    expect(auditLogs.some((l) => l.action === "KYC_DOCUMENT_DOWNLOADED")).toBe(true);

    // Blocking audit failure on download
    const failingAuditDb = {
      ...adminDb,
      collection: (name: string) => {
        if (name === "forensic_logs") {
          return {
            add: async () => {
              throw new Error("Audit write failed");
            },
          };
        }
        return adminDb.collection(name);
      },
    };
    await expect(
      KycService.downloadKycBinaryDocument({
        adminDb: failingAuditDb,
        storageBucket,
        businessId: "biz-A",
        docId: up.document.id,
        actorUid: "owner-1",
        actorRole: "OWNER",
      })
    ).rejects.toMatchObject({ code: "AUDIT_LOG_FAILED" });
  });

  it("supports full administrative KYC lifecycle without Firebase Storage (NOT_SUBMITTED -> PENDING_REVIEW -> REJECTED -> PENDING_REVIEW -> APPROVED)", async () => {
    const { adminDb, businesses, auditLogs } = createKycMockAdminDb();

    // 1. Initial status is NOT_SUBMITTED
    const initial = await KycService.getKycStatus({
      adminDb,
      businessId: "biz-admin-only",
      actorRole: "OWNER",
    });
    expect(initial.status).toBe("NOT_SUBMITTED");
    expect(initial.documents).toHaveLength(0);

    // 2. OWNER submits administrative KYC without Storage
    const submitted = await KycService.submitAdministrativeKyc({
      adminDb,
      businessId: "biz-admin-only",
      actorUid: "owner-1",
      actorRole: "OWNER",
      administrativeInfo: {
        legalName: "FinOps Haiti SA",
        nif: "001-234-567-8",
        registrationNumber: "PAT-2026-01",
      },
    });
    expect(submitted.status).toBe("PENDING_REVIEW");
    expect(submitted.mode).toBe("ADMINISTRATIVE_ONLY");
    expect(submitted.documents).toHaveLength(0);
    expect(businesses.get("biz-admin-only")?.kycStatus).toBe("PENDING_REVIEW");
    expect(auditLogs.some((l) => l.action === "KYC_SUBMITTED")).toBe(true);

    // 3. OWNER & MANAGER cannot review
    await expect(
      KycService.reviewKycSubmission({
        adminDb,
        businessId: "biz-admin-only",
        decision: "APPROVE",
        actorUid: "owner-1",
        isSuperAdmin: false,
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_SUPER_ADMIN_ONLY" });

    await expect(
      KycService.reviewKycSubmission({
        adminDb,
        businessId: "biz-admin-only",
        decision: "REJECT",
        rejectionReason: "Manager attempt",
        actorUid: "mgr-1",
        isSuperAdmin: false,
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_SUPER_ADMIN_ONLY" });

    // 4. SUPER_ADMIN rejects with mandatory reason, then OWNER resubmits
    const rejected = await KycService.reviewKycSubmission({
      adminDb,
      businessId: "biz-admin-only",
      decision: "REJECT",
      rejectionReason: "Numéro NIF incomplet.",
      actorUid: "sa-1",
      isSuperAdmin: true,
    });
    expect(rejected.status).toBe("REJECTED");

    const resubmitted = await KycService.submitAdministrativeKyc({
      adminDb,
      businessId: "biz-admin-only",
      actorUid: "owner-1",
      actorRole: "OWNER",
      administrativeInfo: {
        legalName: "FinOps Haiti SA",
        nif: "001-234-567-9",
      },
    });
    expect(resubmitted.status).toBe("PENDING_REVIEW");

    // 5. SUPER_ADMIN approves -> locked against further administrative submission
    const approved = await KycService.reviewKycSubmission({
      adminDb,
      businessId: "biz-admin-only",
      decision: "APPROVE",
      actorUid: "sa-1",
      isSuperAdmin: true,
    });
    expect(approved.status).toBe("APPROVED");
    expect(auditLogs.some((l) => l.action === "KYC_APPROVED")).toBe(true);

    await expect(
      KycService.submitAdministrativeKyc({
        adminDb,
        businessId: "biz-admin-only",
        actorUid: "owner-1",
        actorRole: "OWNER",
        administrativeInfo: { legalName: "Bypass SA", nif: "999-999" },
      })
    ).rejects.toMatchObject({ code: "KYC_ALREADY_APPROVED" });
  });

  it("fails closed with KYC_STORAGE_UNAVAILABLE (503) on upload and download when Storage is unavailable and writes no fake document records", async () => {
    const { adminDb, kycStore, auditLogs, storageBucket } = createKycMockAdminDb();
    const pdfBuf = Buffer.from("%PDF-1.4\n%Valid\n", "utf8");

    // Upload with storageAvailable = false -> rejects with KYC_STORAGE_UNAVAILABLE and leaves kycStore empty
    await expect(
      KycService.uploadKycBinaryDocument({
        adminDb,
        storageBucket: null,
        storageAvailable: false,
        businessId: "biz-no-storage",
        actorUid: "owner-1",
        actorRole: "OWNER",
        docType: "BUSINESS_REGISTRATION",
        fileName: "patente.pdf",
        declaredMimeType: "application/pdf",
        contentBase64: pdfBuf.toString("base64"),
      })
    ).rejects.toMatchObject({ code: "KYC_STORAGE_UNAVAILABLE" });
    expect(kycStore.get(KycService.buildDocId("biz-no-storage"))).toBeUndefined();
    expect(auditLogs.some((l) => l.action === "KYC_DOCUMENT_UPLOADED")).toBe(false);

    // Runtime Storage save failure also fails closed without recording fake Firestore document
    let errorCallbackCalled = false;
    const brokenBucket = {
      file: () => ({
        save: async () => {
          throw new Error("Firebase Storage not provisioned");
        },
        download: async () => {
          throw new Error("Firebase Storage not provisioned");
        },
      }),
    };
    await expect(
      KycService.uploadKycBinaryDocument({
        adminDb,
        storageBucket: brokenBucket,
        storageAvailable: true,
        onStorageError: () => {
          errorCallbackCalled = true;
        },
        businessId: "biz-no-storage",
        actorUid: "owner-1",
        actorRole: "OWNER",
        docType: "BUSINESS_REGISTRATION",
        fileName: "patente.pdf",
        declaredMimeType: "application/pdf",
        contentBase64: pdfBuf.toString("base64"),
      })
    ).rejects.toMatchObject({ code: "KYC_STORAGE_UNAVAILABLE" });
    expect(errorCallbackCalled).toBe(true);
    expect(kycStore.get(KycService.buildDocId("biz-no-storage"))).toBeUndefined();

    // Seed an existing document metadata, then test download when storageAvailable = false -> 503 & no download forensic log
    const up = await KycService.uploadKycBinaryDocument({
      adminDb,
      storageBucket,
      storageAvailable: true,
      businessId: "biz-no-storage",
      actorUid: "owner-1",
      actorRole: "OWNER",
      docType: "OWNER_ID",
      fileName: "id.pdf",
      declaredMimeType: "application/pdf",
      contentBase64: pdfBuf.toString("base64"),
    });
    const logsBeforeDownload = auditLogs.length;

    await expect(
      KycService.downloadKycBinaryDocument({
        adminDb,
        storageBucket: null,
        storageAvailable: false,
        businessId: "biz-no-storage",
        docId: up.document.id,
        actorUid: "owner-1",
        actorRole: "OWNER",
      })
    ).rejects.toMatchObject({ code: "KYC_STORAGE_UNAVAILABLE" });
    expect(auditLogs.length).toBe(logsBeforeDownload);
  });
});
