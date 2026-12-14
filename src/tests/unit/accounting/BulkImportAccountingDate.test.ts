import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { AccountingValidator } from "../../../domains/accounting/security/AccountingValidator";
import { LedgerAdminService } from "../../../domains/accounting/services/LedgerAdminService";
import { buildAccountingPeriodDocId } from "../../../domains/accounting/services/AccountingPeriodService";
import { OrganizationalDimensionResolver } from "../../../domains/ledger/services/OrganizationalDimensionResolver";
import { LedgerRepository } from "../../../repositories/LedgerRepository";
import { analyzeGLDuplicates } from "../../../lib/bulkDuplicateDetector";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import * as safeFetchModule from "../../../utils/safeFetch";

const TEST_HMAC_SECRET_V2 = "test_forensic_hmac_secret_v2_32_chars_min_123456";

function makeOwner(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    uid: "uid_owner_bulk_date",
    email: "owner@finops.test",
    emailVerified: true,
    role: "OWNER",
    business_id: "biz_bulk_date_1",
    isSuperAdmin: false,
    branch_id: "br_1",
    ...overrides,
  };
}

function createInMemoryFirestoreMock(seed?: Record<string, Record<string, any>>) {
  const store = new Map<string, Record<string, any>>(Object.entries(seed || {}));
  const makeDocRef = (path: string) => ({
    path,
    id: path.split("/").pop()!,
  });

  return {
    collection: (col: string) => ({
      doc: (id: string) => makeDocRef(`${col}/${id}`),
    }),
    async runTransaction(fn: (tx: any) => Promise<void>) {
      const stagedWrites = new Map<string, Record<string, any>>();
      const tx = {
        async get(ref: { path: string }) {
          const data = store.get(ref.path);
          return {
            exists: Boolean(data),
            data: () => (data ? { ...data } : undefined),
          };
        },
        set(ref: { path: string }, data: Record<string, any>, opts?: { merge?: boolean }) {
          const prev = opts?.merge ? stagedWrites.get(ref.path) || store.get(ref.path) || {} : {};
          stagedWrites.set(ref.path, { ...prev, ...data });
        },
        update(ref: { path: string }, data: Record<string, any>) {
          const prev = stagedWrites.get(ref.path) || store.get(ref.path) || {};
          stagedWrites.set(ref.path, { ...prev, ...data });
        },
      };
      await fn(tx);
      for (const [k, v] of stagedWrites.entries()) {
        store.set(k, v);
      }
    },
    _store: store,
  };
}

describe("Bulk Import — Selected Accounting Date (Date Comptable d'Imputation) Persistence", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
  });

  afterEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
    vi.restoreAllMocks();
  });

  it("OrganizationalDimensionResolver falls back to selected defaultAccountingDate when CSV row date is blank/whitespace", () => {
    const resolved = OrganizationalDimensionResolver.resolveRow(
      {
        date: "   ",
        type: "EXPENSE",
        category: "EQUIPMENT",
        description: "Achat matériel",
        amount: 5000,
        currency: "HTG",
      },
      "biz_bulk_date_1",
      [],
      [],
      [],
      0,
      "2026-05-01"
    );

    expect(resolved.isFinanciallyValid).toBe(true);
    expect(resolved.financialData.date).toBe("2026-05-01");
  });

  it("LedgerRepository.bulkImportWithAudit forwards selected accountingDate to /api/ledger/bulk-import", async () => {
    const fetchSpy = vi
      .spyOn(safeFetchModule, "safeFetchJson")
      .mockResolvedValue({ success: true, succeededCount: 1, failedCount: 0 } as any);

    const res = await LedgerRepository.bulkImportWithAudit(
      [
        {
          id: "tx_imp_date_1",
          business_id: "biz_bulk_date_1",
          branchId: "br_1",
          departmentId: "dept_1",
          costCenterId: "br_1",
          date: "2026-05-01",
          accountingDate: "2026-05-01",
          type: "INCOME",
          category: "SALES",
          description: "Vente historique mai",
          amount: 1500,
          amount_cents: 150000,
          currency: "HTG",
          debit_account: "1010",
          credit_account: "4010",
          status: "POSTED",
          source: "CSV_IMPORT",
        } as any,
      ],
      {
        id: "f_bulk_1",
        business_id: "biz_bulk_date_1",
      } as any
    );

    expect(res.success).toBe(1);
    expect(res.failed).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/ledger/bulk-import");
    const sent = JSON.parse(String(opts?.body || "{}"));
    expect(sent.entries).toHaveLength(1);
    expect(sent.entries[0].accountingDate).toBe("2026-05-01");
    expect(sent.entries[0].date).toBeUndefined();
    expect(sent.entries[0].status).toBeUndefined();
  });

  it("LedgerAdminService.bulkImportLedgerEntries persists selected accountingDate instead of today's server date", async () => {
    const db = createInMemoryFirestoreMock() as any;
    const serverTodayMs = Date.UTC(2026, 11, 14, 18, 0, 0); // 2026-12-14

    const result = await LedgerAdminService.bulkImportLedgerEntries({
      adminDb: db,
      actor: makeOwner(),
      idempotencyKey: "k_bulk_hist_1",
      nowMs: serverTodayMs,
      body: {
        branchId: "br_1",
        entries: [
          {
            branchId: "br_1",
            currency: "HTG",
            amountCents: 250000,
            debitAccountCode: "1010",
            creditAccountCode: "4010",
            businessReference: "HIST-2026-05-01-A",
            type: "INCOME",
            description: "Vente du 1er mai",
            category: "SALES",
            source: "CSV_IMPORT",
            accountingDate: "2026-05-01",
          },
        ],
      },
    });

    expect(result.succeededCount).toBe(1);
    const savedTxId = result.transactionIds[0];
    const savedDoc = db._store.get(`ledger_transactions/${savedTxId}`);
    expect(savedDoc).toBeDefined();
    expect(savedDoc.date).toBe("2026-05-01");
    expect(savedDoc.accountingDate).toBe("2026-05-01");
    expect(savedDoc.accounting_date).toBe("2026-05-01");
    // Server audit timestamps must still reflect server posting time
    expect(savedDoc.createdAt).toBe("2026-12-14T18:00:00.000Z");
    expect(savedDoc.postedAt).toBe("2026-12-14T18:00:00.000Z");
  });

  it("LedgerAdminService.bulkImportLedgerEntries enforces AccountingPeriod lock on the selected accountingDate period", async () => {
    const closedMayDocId = buildAccountingPeriodDocId("biz_bulk_date_1", "2026-05");
    const closedDecDocId = buildAccountingPeriodDocId("biz_bulk_date_1", "2026-12");

    // Case 1: May 2026 is CLOSED while server today (Dec 2026) is OPEN -> must block May import
    const dbMayClosed = createInMemoryFirestoreMock({
      [`accounting_periods/${closedMayDocId}`]: {
        business_id: "biz_bulk_date_1",
        periodKey: "2026-05",
        status: "CLOSED",
      },
    }) as any;

    await expect(
      LedgerAdminService.bulkImportLedgerEntries({
        adminDb: dbMayClosed,
        actor: makeOwner(),
        idempotencyKey: "k_bulk_may_closed",
        nowMs: Date.UTC(2026, 11, 14),
        body: {
          branchId: "br_1",
          entries: [
            {
              branchId: "br_1",
              currency: "HTG",
              amountCents: 10000,
              debitAccountCode: "1010",
              creditAccountCode: "4010",
              businessReference: "MAY-CLOSED-1",
              type: "INCOME",
              description: "Closed May entry",
              category: "SALES",
              accountingDate: "2026-05-10",
            },
          ],
        },
      })
    ).rejects.toMatchObject({ code: "ACCOUNTING_PERIOD_CLOSED" });

    // Case 2: Dec 2026 is CLOSED while May 2026 is OPEN -> May import must succeed
    const dbDecClosed = createInMemoryFirestoreMock({
      [`accounting_periods/${closedDecDocId}`]: {
        business_id: "biz_bulk_date_1",
        periodKey: "2026-12",
        status: "CLOSED",
      },
    }) as any;

    const openMayRes = await LedgerAdminService.bulkImportLedgerEntries({
      adminDb: dbDecClosed,
      actor: makeOwner(),
      idempotencyKey: "k_bulk_may_open",
      nowMs: Date.UTC(2026, 11, 14),
      body: {
        branchId: "br_1",
        entries: [
          {
            branchId: "br_1",
            currency: "HTG",
            amountCents: 10000,
            debitAccountCode: "1010",
            creditAccountCode: "4010",
            businessReference: "MAY-OPEN-1",
            type: "INCOME",
            description: "Open May entry",
            category: "SALES",
            accountingDate: "2026-05-10",
          },
        ],
      },
    });
    expect(openMayRes.succeededCount).toBe(1);
    expect(dbDecClosed._store.get(`ledger_transactions/${openMayRes.transactionIds[0]}`)?.date).toBe("2026-05-10");
  });

  it("Rejects invalid accountingDate in bulk import and keeps CLIENT_DATE_INJECTION_FORBIDDEN on disallowed routes", async () => {
    const db = createInMemoryFirestoreMock() as any;

    await expect(
      LedgerAdminService.bulkImportLedgerEntries({
        adminDb: db,
        actor: makeOwner(),
        idempotencyKey: "k_bulk_bad_date",
        body: {
          branchId: "br_1",
          entries: [
            {
              branchId: "br_1",
              currency: "HTG",
              amountCents: 10000,
              debitAccountCode: "1010",
              creditAccountCode: "4010",
              businessReference: "BAD-DATE-1",
              type: "INCOME",
              description: "Bad calendar date",
              category: "SALES",
              accountingDate: "2026-02-30",
            },
          ],
        },
      })
    ).rejects.toMatchObject({ code: "INVALID_ACCOUNTING_DATE" });

    // Non-bulk validator still forbids client accountingDate/date injection
    expect(() =>
      AccountingValidator.validateLedgerIntent({
        rawClientPayload: { accountingDate: "2026-05-01" },
        businessId: "biz_bulk_date_1",
        branchId: "br_1",
        currency: "HTG",
        amountCents: 1000,
        debitAccountCode: "1010",
        creditAccountCode: "4010",
        businessReference: "CASHIER-NO-BACKDATE",
        type: "INCOME",
        description: "Live till",
        category: "SALES",
      })
    ).toThrow(/CLIENT_DATE_INJECTION_FORBIDDEN|déterminée côté serveur/i);
  });

  it("analyzeGLDuplicates computes accountingPeriod from the updated preview accountingDate", () => {
    const analysis = analyzeGLDuplicates(
      [
        {
          date: "2026-05-01",
          type: "INCOME",
          category: "SALES",
          description: "Vente mai",
          amount: 1000,
        },
      ],
      [],
      "biz_bulk_date_1"
    );

    expect(analysis.accountingPeriod.startDate).toBe("2026-05-01");
    expect(analysis.accountingPeriod.endDate).toBe("2026-05-01");
  });
});
