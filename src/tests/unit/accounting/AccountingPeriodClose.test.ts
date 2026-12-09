import { describe, it, expect } from "vitest";
import {
  AccountingPeriodService,
  buildAccountingPeriodDocId,
  parseAndValidatePeriodKey,
} from "../../../domains/accounting/services/AccountingPeriodService";
import { LedgerAdminService } from "../../../domains/accounting/services/LedgerAdminService";

function createPeriodMockAdminDb(seed?: {
  periods?: Record<string, any>;
  ledger?: Array<{ id: string; data: any }>;
}) {
  const periods = new Map<string, any>(Object.entries(seed?.periods || {}));
  const ledgerDocs = seed?.ledger || [];
  const auditLogs: any[] = [];

  const adminDb = {
    collection: (name: string) => ({
      doc: (id?: string) => {
        const docId = id || `auto_${Date.now()}_${Math.random().toString(16).slice(2)}`;
        return {
          __collection: name,
          __id: docId,
          get: async () => {
            if (name === "accounting_periods") {
              const d = periods.get(docId);
              return { exists: Boolean(d), id: docId, data: () => d };
            }
            return { exists: false, id: docId, data: () => undefined };
          },
        };
      },
      where: (_field: string, _op: string, bizId: string) => ({
        __collection: name,
        __bizId: bizId,
        get: async () => {
          if (name === "accounting_periods") {
            const docs: any[] = [];
            periods.forEach((val, key) => {
              if (val.business_id === bizId) docs.push({ id: key, data: () => val });
            });
            return { docs };
          }
          if (name === "ledger_transactions") {
            return {
              docs: ledgerDocs
                .filter((d) => d.data.business_id === bizId)
                .map((d) => ({ id: d.id, data: () => d.data })),
            };
          }
          return { docs: [] };
        },
      }),
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const tx = {
        get: async (refOrQuery: any) => {
          if (refOrQuery?.__collection === "accounting_periods" && refOrQuery?.__id) {
            const d = periods.get(refOrQuery.__id);
            return { exists: Boolean(d), id: refOrQuery.__id, data: () => d };
          }
          if (refOrQuery?.__collection === "ledger_transactions" && refOrQuery?.__bizId) {
            return {
              docs: ledgerDocs
                .filter((d) => d.data.business_id === refOrQuery.__bizId)
                .map((d) => ({ id: d.id, data: () => d.data })),
            };
          }
          return { exists: false, docs: [] };
        },
        set: (ref: any, data: any) => {
          if (ref.__collection === "accounting_periods") {
            periods.set(ref.__id, data);
          } else if (ref.__collection === "forensic_logs") {
            auditLogs.push(data);
          }
        },
      };
      return fn(tx);
    },
  };

  return { adminDb, periods, auditLogs };
}

describe("LOT B — General Ledger Periodic Close & Retroactive Entry Protection", () => {
  it("validates periodKey YYYY-MM and rejects malformed keys", () => {
    expect(parseAndValidatePeriodKey("2026-02")).toEqual({
      periodKey: "2026-02",
      startDate: "2026-02-01",
      endDate: "2026-02-28",
    });
    expect(() => parseAndValidatePeriodKey("2026-13")).toThrow(/invalide/);
    expect(() => parseAndValidatePeriodKey("bad-key")).toThrow(/invalide/);
  });

  it("allows OWNER and ACCOUNTANT to close a balanced period and writes atomic forensic audit log", async () => {
    const { adminDb, periods, auditLogs } = createPeriodMockAdminDb({
      ledger: [
        {
          id: "tx-1",
          data: {
            business_id: "biz-1",
            date: "2026-03-10",
            type: "INCOME",
            status: "POSTED",
            currency: "HTG",
            amountCents: 100000,
            debitAccountCode: "1010",
            creditAccountCode: "4010",
          },
        },
        {
          id: "tx-2",
          data: {
            business_id: "biz-1",
            date: "2026-03-15",
            type: "EXPENSE",
            status: "POSTED",
            currency: "HTG",
            amountCents: 40000,
            debitAccountCode: "5010",
            creditAccountCode: "1010",
          },
        },
      ],
    });

    const closed = await AccountingPeriodService.closePeriod({
      adminDb,
      businessId: "biz-1",
      periodKey: "2026-03",
      actorUid: "acc-1",
      actorRole: "ACCOUNTANT",
    });

    expect(closed.status).toBe("CLOSED");
    expect(closed.summary?.postedCount).toBe(2);
    expect(closed.summary?.netResultByCurrency.HTG).toBe(600);
    expect(periods.get(buildAccountingPeriodDocId("biz-1", "2026-03"))?.status).toBe("CLOSED");
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0].action).toBe("ACCOUNTING_PERIOD_CLOSED");
  });

  it("blocks double-close on an already CLOSED period", async () => {
    const docId = buildAccountingPeriodDocId("biz-1", "2026-03");
    const { adminDb } = createPeriodMockAdminDb({
      periods: { [docId]: { business_id: "biz-1", periodKey: "2026-03", status: "CLOSED" } },
    });

    await expect(
      AccountingPeriodService.closePeriod({
        adminDb,
        businessId: "biz-1",
        periodKey: "2026-03",
        actorUid: "owner-1",
        actorRole: "OWNER",
      })
    ).rejects.toMatchObject({ code: "PERIOD_ALREADY_CLOSED" });
  });

  it("blocks close when PENDING/DRAFT entries or unbalanced entries exist", async () => {
    const { adminDb: pendingDb } = createPeriodMockAdminDb({
      ledger: [{ id: "tx-p", data: { business_id: "biz-1", date: "2026-03-05", status: "PENDING", amountCents: 5000 } }],
    });
    await expect(
      AccountingPeriodService.closePeriod({ adminDb: pendingDb, businessId: "biz-1", periodKey: "2026-03", actorUid: "owner-1", actorRole: "OWNER" })
    ).rejects.toMatchObject({ code: "PERIOD_CLOSE_BLOCKED_PENDING_ENTRIES" });

    const { adminDb: unbalancedDb } = createPeriodMockAdminDb({
      ledger: [{ id: "tx-u", data: { business_id: "biz-1", date: "2026-03-05", status: "POSTED", debit_cents: 5000, credit_cents: 4000 } }],
    });
    await expect(
      AccountingPeriodService.closePeriod({ adminDb: unbalancedDb, businessId: "biz-1", periodKey: "2026-03", actorUid: "owner-1", actorRole: "OWNER" })
    ).rejects.toMatchObject({ code: "PERIOD_CLOSE_UNBALANCED" });
  });

  it("denies MANAGER, AUDITOR, Tellers, and unknown roles from closing a period", async () => {
    const { adminDb } = createPeriodMockAdminDb();
    for (const role of ["MANAGER", "AUDITOR", "MASTER_HEAD_TELLER", "HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "UNKNOWN"]) {
      await expect(
        AccountingPeriodService.closePeriod({ adminDb, businessId: "biz-1", periodKey: "2026-03", actorUid: "u-1", actorRole: role })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
    }
  });

  it("blocks retroactive ledger writes into a CLOSED period via LedgerAdminService", async () => {
    const docId = buildAccountingPeriodDocId("biz-1", "2026-03");
    const closedPeriods = new Map([[docId, { business_id: "biz-1", periodKey: "2026-03", status: "CLOSED" }]]);

    const mockAdminDb = {
      collection: (name: string) => ({
        doc: (id?: string) => ({ __collection: name, __id: id || "id_1" }),
      }),
      runTransaction: async (fn: (tx: any) => Promise<any>) => {
        const tx = {
          get: async (ref: any) => {
            if (ref.__collection === "accounting_periods") {
              const d = closedPeriods.get(ref.__id);
              return { exists: Boolean(d), id: ref.__id, data: () => d };
            }
            return { exists: false, data: () => undefined };
          },
          set: () => {},
        };
        return fn(tx);
      },
    };

    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: mockAdminDb,
        actor: { uid: "owner-1", role: "OWNER", business_id: "biz-1", isSuperAdmin: false } as any,
        idempotencyKey: "idem-retro-1",
        nowMs: Date.UTC(2026, 2, 12), // 2026-03-12
        body: {
          businessId: "biz-1",
          branchId: "br-1",
          type: "EXPENSE",
          currency: "HTG",
          amountCents: 10000,
          debitAccountCode: "5010",
          creditAccountCode: "1010",
          businessReference: "REF-RETRO-1",
          description: "Retroactive write test",
        },
      })
    ).rejects.toMatchObject({ code: "ACCOUNTING_PERIOD_CLOSED" });
  });

  it("restricts period reopening to OWNER/SUPER_ADMIN with mandatory reason and audit log", async () => {
    const docId = buildAccountingPeriodDocId("biz-1", "2026-03");
    const { adminDb, auditLogs } = createPeriodMockAdminDb({
      periods: { [docId]: { business_id: "biz-1", periodKey: "2026-03", startDate: "2026-03-01", endDate: "2026-03-31", status: "CLOSED" } },
    });

    await expect(
      AccountingPeriodService.reopenPeriod({ adminDb, businessId: "biz-1", periodKey: "2026-03", reason: "Ajustement audit", actorUid: "acc-1", actorRole: "ACCOUNTANT" })
    ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

    await expect(
      AccountingPeriodService.reopenPeriod({ adminDb, businessId: "biz-1", periodKey: "2026-03", reason: "no", actorUid: "owner-1", actorRole: "OWNER" })
    ).rejects.toMatchObject({ code: "REOPEN_REASON_REQUIRED" });

    const reopened = await AccountingPeriodService.reopenPeriod({
      adminDb,
      businessId: "biz-1",
      periodKey: "2026-03",
      reason: "Correction écriture bancaire validée",
      actorUid: "owner-1",
      actorRole: "OWNER",
    });

    expect(reopened.status).toBe("OPEN");
    expect(auditLogs[0].action).toBe("ACCOUNTING_PERIOD_REOPENED");
  });

  it("rejects single-sided POSTED entries missing debit/credit account codes as unbalanced", async () => {
    const { adminDb } = createPeriodMockAdminDb({
      ledger: [
        {
          id: "tx-incomplete",
          data: {
            business_id: "biz-1",
            date: "2026-03-10",
            type: "EXPENSE",
            status: "POSTED",
            currency: "HTG",
            amountCents: 10000,
          },
        },
      ],
    });

    await expect(
      AccountingPeriodService.closePeriod({
        adminDb,
        businessId: "biz-1",
        periodKey: "2026-03",
        actorUid: "owner-1",
        actorRole: "OWNER",
      })
    ).rejects.toMatchObject({ code: "PERIOD_CLOSE_UNBALANCED" });
  });

  it("blocks bulkImportLedgerEntries and reverseLedgerEntry inside a CLOSED period", async () => {
    const docId = buildAccountingPeriodDocId("biz-1", "2026-03");
    const closedPeriods = new Map([[docId, { business_id: "biz-1", periodKey: "2026-03", status: "CLOSED" }]]);

    const mockAdminDb = {
      collection: (name: string) => ({
        doc: (id?: string) => ({
          __collection: name,
          __id: id || "id_1",
          get: async () => {
            if (name === "accounting_periods") {
              const d = closedPeriods.get(id || "");
              return { exists: Boolean(d), id: id || "", data: () => d };
            }
            if (name === "ledger_transactions") {
              return {
                exists: true,
                id: id || "",
                data: () => ({ business_id: "biz-1", date: "2026-03-10", status: "POSTED" }),
              };
            }
            return { exists: false, data: () => undefined };
          },
        }),
      }),
      runTransaction: async (fn: (tx: any) => Promise<any>) => {
        const tx = {
          get: async (ref: any) => {
            if (ref.__collection === "accounting_periods") {
              const d = closedPeriods.get(ref.__id);
              return { exists: Boolean(d), id: ref.__id, data: () => d };
            }
            return { exists: false, data: () => undefined };
          },
          set: () => {},
        };
        return fn(tx);
      },
    };

    await expect(
      LedgerAdminService.bulkImportLedgerEntries({
        adminDb: mockAdminDb,
        actor: { uid: "owner-1", role: "OWNER", business_id: "biz-1", isSuperAdmin: false } as any,
        idempotencyKey: "idem-bulk-closed",
        nowMs: Date.UTC(2026, 2, 15),
        body: {
          businessId: "biz-1",
          branchId: "br-1",
          entries: [
            {
              type: "EXPENSE",
              currency: "HTG",
              amountCents: 5000,
              debitAccountCode: "5010",
              creditAccountCode: "1010",
              businessReference: "BULK-CLOSED-1",
              description: "Closed period bulk import",
            },
          ],
        },
      })
    ).rejects.toMatchObject({ code: "ACCOUNTING_PERIOD_CLOSED" });

    await expect(
      LedgerAdminService.reverseLedgerEntry({
        adminDb: mockAdminDb,
        actor: { uid: "owner-1", role: "OWNER", business_id: "biz-1", isSuperAdmin: false } as any,
        txId: "tx-orig-1",
        idempotencyKey: "idem-rev-closed",
        nowMs: Date.UTC(2026, 2, 15),
        body: { businessId: "biz-1", reason: "Reversal test" },
      })
    ).rejects.toMatchObject({ code: "ACCOUNTING_PERIOD_CLOSED" });
  });
});
