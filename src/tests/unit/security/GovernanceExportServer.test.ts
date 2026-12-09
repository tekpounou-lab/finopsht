import { describe, it, expect, vi } from "vitest";
import {
  executeGovernanceExport,
  GovernanceExportError,
  validateGovernanceExportAccess,
} from "../../../services/governance/GovernanceExportService";

function createMockAdminDb(options?: { failAudit?: boolean; returnNoAuditId?: boolean }) {
  const auditWrites: any[] = [];
  const datasets: Record<string, any[]> = {
    ledger_transactions: [
      { id: "tx-1", business_id: "biz-A", date: "2026-03-01", type: "EXPENSE", status: "POSTED", amount: 1500, currency: "HTG", description: "=cmd|'/C calc'!A0" },
      { id: "tx-other", business_id: "biz-B", date: "2026-03-01", type: "INCOME", status: "POSTED", amount: 99999, currency: "HTG", description: "Other tenant" },
    ],
    employees: [
      { id: "emp-1", business_id: "biz-A", name: "+Jean Dupont", role: "MANAGER", branchId: "br-1", departmentId: "dept-1", status: "ACTIVE", baseSalary: 75000, grossSalary: 90000, netPaid: 72000 },
      { id: "emp-other", business_id: "biz-B", name: "Bob Other", role: "OWNER", baseSalary: 120000 },
    ],
    forensic_logs: [
      { id: "log-1", business_id: "biz-A", action: "LOGIN", timestamp: "2026-03-01T10:00:00Z" },
      { id: "log-other", business_id: "biz-B", action: "SECRET_LOG", timestamp: "2026-03-01T10:00:00Z" },
    ],
  };

  const adminDb = {
    collection: (name: string) => ({
      where: (_field: string, _op: string, bizId: string) => ({
        limit: (_n: number) => ({
          get: async () => ({
            docs: (datasets[name] || [])
              .filter((r) => r.business_id === bizId)
              .map((r) => ({ id: r.id, data: () => r })),
          }),
        }),
      }),
      add: async (docData: any) => {
        if (options?.failAudit) {
          throw new Error("Firestore write error");
        }
        auditWrites.push(docData);
        if (options?.returnNoAuditId) {
          return {};
        }
        return { id: `audit-${auditWrites.length}` };
      },
    }),
  };

  return { adminDb, auditWrites };
}

describe("Server-Side Governance Export (POST /api/governance/export)", () => {
  it("authorizes OWNER and SUPER_ADMIN and denies MANAGER, ACCOUNTANT, AUDITOR, all Tellers, and unknown roles", () => {
    expect(validateGovernanceExportAccess("OWNER", false).allowed).toBe(true);
    expect(validateGovernanceExportAccess("EMPLOYEE", true).allowed).toBe(true);
    for (const denied of ["MANAGER", "ACCOUNTANT", "AUDITOR", "MASTER_HEAD_TELLER", "HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "UNKNOWN_ROLE", undefined]) {
      expect(validateGovernanceExportAccess(denied, false).allowed).toBe(false);
    }
  });

  it("rejects unauthorized roles with 403 FORBIDDEN_EXPORT_ROLE before reading data or writing audit", async () => {
    const { adminDb, auditWrites } = createMockAdminDb();
    for (const role of ["MANAGER", "ACCOUNTANT", "AUDITOR", "MASTER_HEAD_TELLER", "HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "UNKNOWN"]) {
      await expect(
        executeGovernanceExport({
          adminDb,
          businessId: "biz-A",
          actorUid: "u-1",
          actorRole: role,
          category: "ledger",
          format: "csv",
        })
      ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN_EXPORT_ROLE" });
    }
    expect(auditWrites).toHaveLength(0);
  });

  it("rejects unknown category or unsupported format with 400 INVALID_EXPORT_PARAMS", async () => {
    const { adminDb } = createMockAdminDb();
    await expect(
      executeGovernanceExport({ adminDb, businessId: "biz-A", actorUid: "u-1", actorRole: "OWNER", category: "secrets", format: "csv" })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_EXPORT_PARAMS" });

    await expect(
      executeGovernanceExport({ adminDb, businessId: "biz-A", actorUid: "u-1", actorRole: "OWNER", category: "audit_logs", format: "csv" })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_EXPORT_PARAMS" });

    await expect(
      executeGovernanceExport({ adminDb, businessId: "biz-A", actorUid: "u-1", actorRole: "OWNER", category: "ledger", format: "xml" })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_EXPORT_PARAMS" });
  });

  it("exports tenant-isolated employees without gross salaries, neutralizes CSV injection, and writes Admin SDK audit log", async () => {
    const { adminDb, auditWrites } = createMockAdminDb();
    const res = await executeGovernanceExport({
      adminDb,
      businessId: "biz-A",
      actorUid: "owner-1",
      actorEmail: "owner@biz-a.com",
      actorRole: "OWNER",
      category: "employees",
      format: "csv",
    });

    expect(res.recordCount).toBe(1);
    expect(res.auditLogId).toBe("audit-1");
    expect(res.content).toContain("'+Jean Dupont");
    expect(res.content).not.toContain("Bob Other");
    expect(res.content).not.toContain("75000");
    expect(res.content).not.toContain("90000");
    expect(res.content).not.toContain("72000");
    expect(auditWrites).toHaveLength(1);
    expect(auditWrites[0].action).toBe("GOVERNANCE_DATA_EXPORT");
    expect(auditWrites[0].business_id).toBe("biz-A");
    expect(auditWrites[0].source).toBe("SERVER_ADMIN_SDK");
  });

  it("exports ledger CSV with formula injection neutralized and isolates other tenants", async () => {
    const { adminDb } = createMockAdminDb();
    const res = await executeGovernanceExport({
      adminDb,
      businessId: "biz-A",
      actorUid: "sa-1",
      actorRole: "EMPLOYEE",
      isSuperAdmin: true,
      category: "ledger",
      format: "csv",
    });

    expect(res.recordCount).toBe(1);
    expect(res.content).toContain("\"'=cmd");
    expect(res.content).not.toContain("Other tenant");
  });

  it("aborts export with 500 AUDIT_LOG_FAILED when server audit logging fails (no file returned)", async () => {
    const { adminDb } = createMockAdminDb({ failAudit: true });
    await expect(
      executeGovernanceExport({
        adminDb,
        businessId: "biz-A",
        actorUid: "owner-1",
        actorRole: "OWNER",
        category: "audit_logs",
        format: "json",
      })
    ).rejects.toMatchObject({ statusCode: 500, code: "AUDIT_LOG_FAILED" });
  });
});
