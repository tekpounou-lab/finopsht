import { describe, it, expect, vi, beforeEach } from "vitest";

const mockGetDocs = vi.fn();

vi.mock("firebase/firestore", async () => {
  const actual = await vi.importActual<typeof import("firebase/firestore")>("firebase/firestore");
  return {
    ...actual,
    collection: vi.fn((_db: any, ...segments: string[]) => ({ __col: segments.join("/") })),
    where: vi.fn((field: string, op: string, value: any) => ({ __type: "where", field, op, value })),
    orderBy: vi.fn((field: string, dir: string = "asc") => ({ __type: "orderBy", field, dir })),
    limit: vi.fn((n: number) => ({ __type: "limit", n })),
    startAfter: vi.fn((doc: any) => ({ __type: "startAfter", doc })),
    query: vi.fn((target: any, ...constraints: any[]) => {
      const prevConstraints = Array.isArray(target?.__constraints) ? target.__constraints : [];
      return {
        __col: target?.__col || "unknown",
        __constraints: [...prevConstraints, ...constraints],
      };
    }),
    getDocs: (...args: any[]) => mockGetDocs(...args),
  };
});

import {
  toDateOnly,
  toHaitiBusinessDate,
  toUtcDateOnly,
  normalizeCsvDate,
} from "../../utils/dateNormalization";
import { calculatePayrollPostingDate } from "../../lib/payrollPostingDate";
import {
  filterLedgerTransactions,
  calculateLedgerSummary,
} from "../../services/cfo/LedgerFilterEngine";
import type { LedgerTransaction } from "../../types";

const baseTx = (overrides: Partial<LedgerTransaction> & Record<string, any> = {}): LedgerTransaction =>
  ({
    id: "tx_1",
    date: "2026-07-15",
    type: "INCOME",
    amount: 1000,
    amount_cents: 100000,
    description: "Test tx",
    status: "POSTED",
    currency: "HTG",
    business_id: "biz_1",
    branchId: "br_1",
    category: "Sales",
    isImmutable: true,
    signerId: "u_1",
    source: "MANUAL",
    ...overrides,
  }) as LedgerTransaction;

const defaultFilter = {
  startDate: "",
  endDate: "",
  period: "ALL",
  type: ["ALL"],
  category: "ALL",
  branchId: ["ALL"],
  departmentId: ["ALL"],
  employeeId: ["ALL"],
  status: "ALL",
  search: "",
};

describe("Gate 5B-1 — Security: LedgerFilterEngine fail-closed & chronological sort (G5A-09)", () => {
  it("allows MANAGER transactions matching their assigned branch", () => {
    const txs = [baseTx({ id: "t1", branchId: "br_1" })];
    const res = filterLedgerTransactions(txs, defaultFilter, {
      businessId: "biz_1",
      currentRole: "MANAGER",
      currentBranchId: "br_1",
    });
    expect(res.map((t) => t.id)).toEqual(["t1"]);
  });

  it("denies MANAGER transactions from a different branch", () => {
    const txs = [baseTx({ id: "t2", branchId: "br_2" })];
    const res = filterLedgerTransactions(txs, defaultFilter, {
      businessId: "biz_1",
      currentRole: "MANAGER",
      currentBranchId: "br_1",
    });
    expect(res).toEqual([]);
  });

  it("fails closed for MANAGER when transaction branchId/branch_id is missing", () => {
    const txs = [baseTx({ id: "t3", branchId: undefined, branch_id: undefined })];
    const res = filterLedgerTransactions(txs, defaultFilter, {
      businessId: "biz_1",
      currentRole: "MANAGER",
      currentBranchId: "br_1",
    });
    expect(res).toEqual([]);
  });

  it("fails closed for MANAGER when currentBranchId is missing", () => {
    const txs = [baseTx({ id: "t3b", branchId: "br_1" })];
    const res = filterLedgerTransactions(txs, defaultFilter, {
      businessId: "biz_1",
      currentRole: "MANAGER",
      currentBranchId: null,
    });
    expect(res).toEqual([]);
  });

  it("fails closed when transaction business_id/businessId is missing", () => {
    const txs = [baseTx({ id: "t4", business_id: undefined, businessId: undefined })];
    const res = filterLedgerTransactions(txs, defaultFilter, {
      businessId: "biz_1",
      currentRole: "OWNER",
    });
    expect(res).toEqual([]);
  });

  it("preserves OWNER visibility across branches within the same business", () => {
    const txs = [
      baseTx({ id: "t1", branchId: "br_1" }),
      baseTx({ id: "t2", branchId: "br_2" }),
      baseTx({ id: "t3", branchId: undefined }),
    ];
    const res = filterLedgerTransactions(txs, defaultFilter, {
      businessId: "biz_1",
      currentRole: "OWNER",
    });
    expect(res.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("sorts Firestore Timestamp, ISO date, and invalid dates without NaN corruption", () => {
    const txs = [
      baseTx({
        id: "tx_ts",
        date: { toDate: () => new Date("2026-07-20T15:00:00.000Z") } as any,
        amount: 500,
        amount_cents: 50000,
      }),
      baseTx({
        id: "tx_iso",
        date: "2026-07-10",
        amount: 200,
        amount_cents: 20000,
      }),
      baseTx({
        id: "tx_invalid",
        date: "not-a-valid-date",
        amount: 100,
        amount_cents: 10000,
      }),
    ];
    const summary = calculateLedgerSummary(txs);
    expect(summary.count).toBe(3);
    expect(Number.isNaN(summary.totalIncomeCents)).toBe(false);
    expect(summary.totalIncomeCents).toBe(80000);
    for (const item of summary.transactionsWithBalance) {
      expect(Number.isNaN(item.computedBalance)).toBe(false);
    }
  });
});

describe("Gate 5B-1 — Canonical Date Normalization & Haiti/UTC Timezone Policy (G5A-04 & G5A-10)", () => {
  it("preserves strict YYYY-MM-DD business dates verbatim without timezone shift", () => {
    expect(toDateOnly("2026-07-15")).toBe("2026-07-15");
    expect(toHaitiBusinessDate("2026-01-01")).toBe("2026-01-01");
    expect(toUtcDateOnly("2026-12-31")).toBe("2026-12-31");
  });

  it("handles midnight UTC vs Haiti (America/Port-au-Prince) day boundary deterministically", () => {
    expect(toHaitiBusinessDate("2026-07-15T00:00:00Z")).toBe("2026-07-14");
    expect(toUtcDateOnly("2026-07-15T00:00:00Z")).toBe("2026-07-15");
  });

  it("handles Haiti evening instant that crosses midnight in UTC", () => {
    expect(toHaitiBusinessDate("2026-07-16T02:00:00Z")).toBe("2026-07-15");
    expect(toUtcDateOnly("2026-07-16T02:00:00Z")).toBe("2026-07-16");
    expect(toHaitiBusinessDate("2026-07-15T22:00:00-04:00")).toBe("2026-07-15");
    expect(toHaitiBusinessDate("2026-07-15T00:00:00-04:00")).toBe("2026-07-15");
  });

  it("projects Firestore Timestamp and JS Date identically under default UTC and explicit Haiti policies", () => {
    const instant = new Date("2026-07-16T02:00:00.000Z");
    const tsWithToDate = { toDate: () => instant };
    const tsWithSeconds = { seconds: Math.floor(instant.getTime() / 1000), nanoseconds: 0 };

    // Default UTC policy (canonical calendar date, consistent across Date and Timestamp)
    expect(toDateOnly(instant)).toBe("2026-07-16");
    expect(toDateOnly(tsWithToDate)).toBe("2026-07-16");
    expect(toDateOnly(tsWithSeconds)).toBe("2026-07-16");
    expect(toUtcDateOnly(instant)).toBe("2026-07-16");
    expect(toUtcDateOnly(tsWithToDate)).toBe("2026-07-16");
    expect(toUtcDateOnly(tsWithSeconds)).toBe("2026-07-16");

    // Explicit Haiti (America/Port-au-Prince) business calendar policy
    expect(toHaitiBusinessDate(instant)).toBe("2026-07-15");
    expect(toHaitiBusinessDate(tsWithToDate)).toBe("2026-07-15");
    expect(toHaitiBusinessDate(tsWithSeconds)).toBe("2026-07-15");
    expect(toDateOnly(instant, undefined, { timezone: "HAITI" })).toBe("2026-07-15");
  });

  it("parses abbreviated textual month dates (15-Jul-2026) and rejects invalid textual months (REG-5B5-02)", () => {
    expect(toDateOnly("15-Jul-2026")).toBe("2026-07-15");
    expect(toDateOnly("15-InvalidMonth-2026")).toBe("");
    expect(toDateOnly("2026-10-01T00:00:00.000Z")).toBe("2026-10-01");
    expect(toDateOnly("2026-07-15T02:30:00+02:00")).toBe("2026-07-15");
  });

  it("validates leap years and rejects invalid dates without silent coercion", () => {
    expect(toDateOnly("2024-02-29")).toBe("2024-02-29");
    expect(toDateOnly("2026-02-29")).toBe("");
    expect(toDateOnly("2026-02-30")).toBe("");
    expect(toDateOnly("not-a-date")).toBe("");
    expect(toDateOnly("99/99/2026")).toBe("");
    expect(normalizeCsvDate("2026-02-30")).toBe("");
  });

  it("supports explicit ambiguous date order policies (MDY, DMY, REJECT)", () => {
    expect(toDateOnly("03/04/2026", undefined, { ambiguousOrder: "MDY" })).toBe("2026-03-04");
    expect(toDateOnly("03/04/2026", undefined, { ambiguousOrder: "DMY" })).toBe("2026-04-03");
    expect(toDateOnly("03/04/2026", undefined, { ambiguousOrder: "REJECT" })).toBe("");
    expect(normalizeCsvDate("03/04/2026", undefined, true)).toBe("2026-04-03");
    expect(normalizeCsvDate("03/04/2026", undefined, false)).toBe("2026-03-04");
  });
});

describe("Gate 5B-1 — PayrollPostingDate MONTHLY vs Q1/Q2 (G5A-08)", () => {
  it("posts explicit MONTHLY cycles on the last calendar day of the month (including leap years)", () => {
    expect(
      calculatePayrollPostingDate({
        cycleType: "MONTHLY",
        startDate: "2026-03-01",
        endDate: "2026-03-31",
      })
    ).toBe("2026-03-31");

    expect(
      calculatePayrollPostingDate({
        cycleType: "MONTHLY",
        startDate: "2024-02-01",
        endDate: "2024-02-29",
      })
    ).toBe("2024-02-29");

    expect(
      calculatePayrollPostingDate({
        cycleType: "MONTHLY",
        startDate: "2026-02-01",
        endDate: "2026-02-28",
      })
    ).toBe("2026-02-28");
  });

  it("infers full-month cycles (1..30/31) as end-of-month when cycleType is omitted", () => {
    expect(
      calculatePayrollPostingDate({
        startDate: "2026-04-01",
        endDate: "2026-04-30",
      })
    ).toBe("2026-04-30");
  });

  it("preserves Q1, Q2, and explicit effectiveAccountingDate behavior", () => {
    expect(
      calculatePayrollPostingDate({
        label: "Q1",
        startDate: "2026-03-01",
        endDate: "2026-03-15",
      })
    ).toBe("2026-03-15");

    expect(
      calculatePayrollPostingDate({
        label: "Q2",
        startDate: "2026-03-16",
        endDate: "2026-03-31",
      })
    ).toBe("2026-03-31");

    expect(
      calculatePayrollPostingDate({
        cycleType: "MONTHLY",
        startDate: "2026-03-01",
        effectiveAccountingDate: "2026-03-28",
      })
    ).toBe("2026-03-28");
  });
});

describe("Gate 5B-1 — Repository & Query Behavior (Attendance, Currency, Ledger, Analytics, Dashboard)", () => {
  beforeEach(() => {
    mockGetDocs.mockReset();
  });

  it("DashboardQueryService deduplicates canonical leave_requests and legacy leaves by document ID", async () => {
    mockGetDocs.mockImplementation(async (q: any) => {
      if (q.__col === "leave_requests") {
        return { docs: [{ id: "lr_1", data: () => ({}) }, { id: "lr_shared", data: () => ({}) }], size: 2 };
      }
      if (q.__col === "leaves") {
        return { docs: [{ id: "lr_shared", data: () => ({}) }, { id: "leg_1", data: () => ({}) }], size: 2 };
      }
      return { docs: [], size: 0 };
    });

    const { DashboardQueryService } = await import("../../services/query/DashboardQueryService");
    DashboardQueryService.invalidateCache("biz_dedup");
    const metrics = await DashboardQueryService.queryMetrics("biz_dedup");
    expect(metrics.pendingLeavesCount).toBe(3);
    expect(mockGetDocs).toHaveBeenCalledTimes(5);
  });

  it("AnalyticsRepository.fetchTransactions uses distinct cache keys per pagination cursor and avoids 4-field uncovered query", async () => {
    let callCount = 0;
    const seenQueries: any[] = [];
    mockGetDocs.mockImplementation(async (q: any) => {
      callCount += 1;
      seenQueries.push(q);
      const docId = `tx_page_${callCount}`;
      const fakeDoc = {
        id: docId,
        data: () => ({ business_id: "biz_p", type: "INCOME", branchId: "br_1", date: "2026-07-15" }),
      };
      return {
        docs: [fakeDoc],
        forEach: (cb: any) => cb(fakeDoc),
      };
    });

    const { AnalyticsRepository } = await import("../../domains/analytics/repositories/AnalyticsRepository");
    AnalyticsRepository.invalidateCache();

    const p1 = await AnalyticsRepository.fetchTransactions("biz_p", { type: "INCOME", branchId: "br_1", limitSize: 1 });
    const p2 = await AnalyticsRepository.fetchTransactions("biz_p", {
      type: "INCOME",
      branchId: "br_1",
      limitSize: 1,
      lastDoc: { id: "tx_page_1" } as any,
    });

    expect(p1.items[0].id).toBe("tx_page_1");
    expect(p2.items[0].id).toBe("tx_page_2");
    expect(callCount).toBe(2);
    // Must not send both `type` and `branchId` to Firestore simultaneously
    const whereFields = seenQueries[0].__constraints
      .filter((c: any) => c.__type === "where")
      .map((c: any) => c.field);
    expect(whereFields).toContain("business_id");
    expect(whereFields).toContain("branchId");
    expect(whereFields).not.toContain("type");
  });

  it("AttendanceRepository.listByEmployeeAndDate falls back cleanly to (business_id, date DESC) on missing-index error", async () => {
    mockGetDocs
      .mockRejectedValueOnce(Object.assign(new Error("The query requires an index"), { code: "failed-precondition" }))
      .mockResolvedValueOnce({
        docs: [
          { id: "a1", data: () => ({ business_id: "biz_1", employeeId: "emp_1", date: "2026-07-15", status: "NORMAL" }) },
          { id: "a2", data: () => ({ business_id: "biz_1", employeeId: "emp_2", date: "2026-07-15", status: "NORMAL" }) },
        ],
      });

    const { AttendanceRepository } = await import("../../repositories/AttendanceRepository");
    const records = await AttendanceRepository.listByEmployeeAndDate("biz_1", "emp_1", "2026-07-01", "2026-07-31");
    expect(records.length).toBe(1);
    expect(records[0].id).toBe("a1");
  }, 15000);

  it("LedgerRepository.listByBusiness pushes date bounds + orderBy(date, desc) and avoids dual `in` clauses", async () => {
    const capturedQueries: any[] = [];
    mockGetDocs.mockImplementation(async (q: any) => {
      capturedQueries.push(q);
      return {
        docs: [
          {
            id: "l1",
            data: () => ({
              business_id: "biz_1",
              branch_id: "br_1",
              department_id: "dep_1",
              date: "2026-07-15",
              type: "INCOME",
              amount: 100,
              status: "POSTED",
            }),
          },
        ],
      };
    });

    const { LedgerRepository } = await import("../../repositories/LedgerRepository");
    const txs = await LedgerRepository.listByBusiness("biz_1", {
      startDate: "2026-07-01",
      endDate: "2026-07-31",
      branchId: ["br_1"],
      departmentId: ["dep_1"],
      limitTo: 10,
    });

    expect(txs.length).toBe(1);
    const constraints = capturedQueries[0].__constraints;
    const inClauses = constraints.filter((c: any) => c.__type === "where" && c.op === "in");
    expect(inClauses.length).toBe(0);
    expect(constraints.some((c: any) => c.__type === "orderBy" && c.field === "date" && c.dir === "desc")).toBe(true);
    expect(constraints.some((c: any) => c.__type === "where" && c.field === "date" && c.op === ">=")).toBe(true);
    expect(constraints.some((c: any) => c.__type === "where" && c.field === "date" && c.op === "<=")).toBe(true);
  });

  it("CurrencyRateRepository.getRatesForPeriod never masks permission-denied errors", async () => {
    const resilientMod = await import("../../utils/resilientFirestore");
    vi.spyOn(resilientMod, "resilientGetDocs").mockRejectedValueOnce(
      Object.assign(new Error("Missing or insufficient permissions"), { code: "permission-denied" })
    );

    const { CurrencyRateRepository } = await import("../../repositories/CurrencyRateRepository");
    await expect(
      CurrencyRateRepository.getRatesForPeriod("biz_fx", "2026-07-01", "2026-07-31")
    ).rejects.toThrow(/permissions/i);
  });
});
