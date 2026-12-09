export type GovernanceExportCategory = "ledger" | "employees" | "audit_logs";
export type GovernanceExportFormat = "csv" | "json";

export function escapeCsvCellSafe(value: unknown): string {
  if (value === null || value === undefined) return '""';
  let str = String(value);
  if (/^[=+\-@]/.test(str)) {
    str = "'" + str;
  }
  str = str.replace(/"/g, '""');
  return `"${str}"`;
}

export function validateGovernanceExportAccess(
  actorRole?: string,
  isSuperAdmin: boolean = false
): { allowed: boolean; effectiveRole: string } {
  const effectiveRole = isSuperAdmin
    ? "SUPER_ADMIN"
    : String(actorRole || "").trim().toUpperCase();
  const allowed = effectiveRole === "OWNER" || effectiveRole === "SUPER_ADMIN";
  return { allowed, effectiveRole: effectiveRole || "UNASSIGNED" };
}

export function validateGovernanceExportParams(
  category: unknown,
  format: unknown
): { valid: true; category: GovernanceExportCategory; format: GovernanceExportFormat } | { valid: false; message: string } {
  const cat = String(category || "").trim() as GovernanceExportCategory;
  const fmt = String(format || "").trim().toLowerCase() as GovernanceExportFormat;

  if (cat !== "ledger" && cat !== "employees" && cat !== "audit_logs") {
    return { valid: false, message: `Unsupported export category '${String(category || "")}'.` };
  }
  if (fmt !== "csv" && fmt !== "json") {
    return { valid: false, message: `Unsupported export format '${String(format || "")}'.` };
  }
  if (cat === "audit_logs" && fmt !== "json") {
    return { valid: false, message: "Audit logs export only supports JSON format." };
  }
  return { valid: true, category: cat, format: fmt };
}

export class GovernanceExportError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ExecuteGovernanceExportParams {
  adminDb: any;
  businessId: string;
  actorUid: string;
  actorEmail?: string;
  actorRole?: string;
  isSuperAdmin?: boolean;
  category: unknown;
  format: unknown;
  ipAddress?: string;
  userAgent?: string;
}

export interface GovernanceExportResult {
  filename: string;
  content: string;
  mimeType: string;
  recordCount: number;
  auditLogId: string;
  category: GovernanceExportCategory;
  format: GovernanceExportFormat;
}

/**
 * Server-side Governance Export Engine using Firebase Admin SDK.
 * Guarantees RBAC, tenant isolation, salary exclusion, CSV injection prevention,
 * and mandatory Admin SDK audit logging BEFORE returning any export payload.
 */
export async function executeGovernanceExport(
  params: ExecuteGovernanceExportParams
): Promise<GovernanceExportResult> {
  const {
    adminDb,
    businessId,
    actorUid,
    actorEmail,
    actorRole,
    isSuperAdmin = false,
    category: rawCategory,
    format: rawFormat,
    ipAddress = "SERVER",
    userAgent = "UNKNOWN",
  } = params;

  // 1. Validate Actor Role (OWNER or SUPER_ADMIN only)
  const access = validateGovernanceExportAccess(actorRole, isSuperAdmin);
  if (!access.allowed) {
    throw new GovernanceExportError(
      403,
      "FORBIDDEN_EXPORT_ROLE",
      `Role '${access.effectiveRole}' is not authorized to export governance data.`
    );
  }

  // 2. Validate Tenant Context
  const cleanBizId = String(businessId || "").trim();
  if (!cleanBizId) {
    throw new GovernanceExportError(400, "MISSING_TENANT_CONTEXT", "Valid businessId is required.");
  }

  // 3. Validate Category & Format
  const parsed = validateGovernanceExportParams(rawCategory, rawFormat);
  if (parsed.valid === false) {
    throw new GovernanceExportError(400, "INVALID_EXPORT_PARAMS", parsed.message);
  }
  const { category, format } = parsed;

  if (!adminDb) {
    throw new GovernanceExportError(503, "ADMIN_DB_UNAVAILABLE", "Firebase Admin Firestore is unavailable.");
  }

  const belongsToTenant = (docData: any) => {
    const docBiz = docData?.business_id || docData?.businessId;
    return docBiz === cleanBizId;
  };

  const dateTag = new Date().toISOString().split("T")[0];
  let filename = "";
  let content = "";
  let mimeType = "";
  let recordCount = 0;

  // 4. Read Tenant-Scoped Data on Server
  if (category === "ledger") {
    const snap = await adminDb
      .collection("ledger_transactions")
      .where("business_id", "==", cleanBizId)
      .limit(2000)
      .get();
    const rows = snap.docs
      .map((d: any) => ({ id: d.id, ...d.data() }))
      .filter(belongsToTenant);
    recordCount = rows.length;

    if (format === "json") {
      filename = `FINOPS_LEDGER_${cleanBizId}_${dateTag}.json`;
      content = JSON.stringify(
        { businessId: cleanBizId, exportedAt: new Date().toISOString(), count: rows.length, records: rows },
        null,
        2
      );
      mimeType = "application/json;charset=utf-8;";
    } else {
      filename = `FINOPS_LEDGER_${cleanBizId}_${dateTag}.csv`;
      const header = "ID,Date,Type,Statut,Montant,Devise,Succursale,Description\n";
      const body = rows
        .map((t: any) =>
          [
            escapeCsvCellSafe(t.id),
            escapeCsvCellSafe(t.date || t.created_at || ""),
            escapeCsvCellSafe(t.type || ""),
            escapeCsvCellSafe(t.status || ""),
            Number(t.amount || 0),
            escapeCsvCellSafe(t.currency || "HTG"),
            escapeCsvCellSafe(t.branch_id || t.branchId || ""),
            escapeCsvCellSafe(t.description || ""),
          ].join(",")
        )
        .join("\n");
      content = "\uFEFF" + header + body;
      mimeType = "text/csv;charset=utf-8;";
    }
  } else if (category === "employees") {
    const snap = await adminDb
      .collection("employees")
      .where("business_id", "==", cleanBizId)
      .limit(2000)
      .get();

    // Strictly omit salary/compensation fields from governance employee directory export
    const rows = snap.docs
      .map((d: any) => ({ id: d.id, ...d.data() }))
      .filter(belongsToTenant)
      .map((e: any) => ({
        id: e.id,
        name: e.name || e.displayName || "",
        role: e.role || "EMPLOYEE",
        branchId: e.branchId || e.branch_id || "",
        departmentId: e.departmentId || e.department_id || "",
        status: e.status || "ACTIVE",
      }));
    recordCount = rows.length;

    if (format === "json") {
      filename = `FINOPS_EMPLOYEES_${cleanBizId}_${dateTag}.json`;
      content = JSON.stringify(
        { businessId: cleanBizId, exportedAt: new Date().toISOString(), count: rows.length, records: rows },
        null,
        2
      );
      mimeType = "application/json;charset=utf-8;";
    } else {
      filename = `FINOPS_EMPLOYEES_${cleanBizId}_${dateTag}.csv`;
      const header = "ID,Nom,Rôle,Succursale,Département,Statut\n";
      const body = rows
        .map((e: any) =>
          [
            escapeCsvCellSafe(e.id),
            escapeCsvCellSafe(e.name),
            escapeCsvCellSafe(e.role),
            escapeCsvCellSafe(e.branchId),
            escapeCsvCellSafe(e.departmentId),
            escapeCsvCellSafe(e.status),
          ].join(",")
        )
        .join("\n");
      content = "\uFEFF" + header + body;
      mimeType = "text/csv;charset=utf-8;";
    }
  } else {
    const snap = await adminDb
      .collection("forensic_logs")
      .where("business_id", "==", cleanBizId)
      .limit(1000)
      .get();
    const rows = snap.docs
      .map((d: any) => ({ id: d.id, ...d.data() }))
      .filter(belongsToTenant);
    recordCount = rows.length;
    filename = `FINOPS_AUDIT_LOGS_${cleanBizId}_${dateTag}.json`;
    content = JSON.stringify(
      { businessId: cleanBizId, exportedAt: new Date().toISOString(), count: rows.length, records: rows },
      null,
      2
    );
    mimeType = "application/json;charset=utf-8;";
  }

  // 5. Mandatory Server-Side Forensic Audit Log BEFORE returning export payload.
  // Never swallow audit failures: if logging fails, the export MUST abort.
  let auditDocRef: any;
  try {
    auditDocRef = await adminDb.collection("forensic_logs").add({
      timestamp: new Date().toISOString(),
      actorId: actorUid,
      userId: actorUid,
      userName: actorEmail || actorUid,
      userRole: access.effectiveRole,
      userEmail: actorEmail || null,
      business_id: cleanBizId,
      action: "GOVERNANCE_DATA_EXPORT",
      beforeState: "N/A",
      afterState: JSON.stringify({ category, format, recordCount, filename }),
      details: `Server-verified governance export: ${category} (${format.toUpperCase()}) with ${recordCount} record(s).`,
      ipAddress,
      userAgent,
      severity: "AUDIT_GRADE",
      source: "SERVER_ADMIN_SDK",
    });
  } catch (auditErr: any) {
    throw new GovernanceExportError(
      500,
      "AUDIT_LOG_FAILED",
      `Governance export aborted: mandatory server audit log failed (${auditErr?.message || "unknown error"}).`
    );
  }

  if (!auditDocRef?.id) {
    throw new GovernanceExportError(
      500,
      "AUDIT_LOG_FAILED",
      "Governance export aborted: audit log confirmation ID was not returned."
    );
  }

  return {
    filename,
    content,
    mimeType,
    recordCount,
    auditLogId: auditDocRef.id,
    category,
    format,
  };
}
