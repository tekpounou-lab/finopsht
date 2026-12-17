import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useMemo: (fn: () => any) => fn(),
    useEffect: (fn: () => any) => {
      fn();
    }
  };
});

const {
  mockGetDocs,
  mockQuery,
  mockCollection,
  mockWhere,
  mockOrderBy,
  mockLimit,
  mockRealtimeSubscribe,
  mockTenantQuery,
  mockUseRealtimeSubscription,
  mockHandleFirestoreError
} = vi.hoisted(() => ({
  mockGetDocs: vi.fn(),
  mockQuery: vi.fn((...args: any[]) => ({ __type: "query", args })),
  mockCollection: vi.fn((_db: any, name: string) => ({ __type: "collection", name })),
  mockWhere: vi.fn((field: string, op: string, value: any) => ({ __type: "where", field, op, value })),
  mockOrderBy: vi.fn((field: string, dir?: string) => ({ __type: "orderBy", field, dir })),
  mockLimit: vi.fn((n: number) => ({ __type: "limit", n })),
  mockRealtimeSubscribe: vi.fn(() => vi.fn()),
  mockTenantQuery: vi.fn((col: any, bizId: string, ...constraints: any[]) => ({
    __type: "tenantQuery",
    col,
    bizId,
    constraints
  })),
  mockUseRealtimeSubscription: vi.fn(),
  mockHandleFirestoreError: vi.fn()
}));

vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  return {
    ...actual,
    getDocs: mockGetDocs,
    query: mockQuery,
    collection: mockCollection,
    where: mockWhere,
    orderBy: mockOrderBy,
    limit: mockLimit
  };
});

vi.mock("../../../lib/firebase", () => ({
  db: { __mockDb: true },
  auth: { currentUser: { uid: "test-uid" } },
  handleFirestoreError: mockHandleFirestoreError,
  OperationType: { LIST: "list", GET: "get", WRITE: "write" },
  isRetriableFirestoreError: () => false
}));

vi.mock("../../../services/firestore/realtimeManager", () => ({
  realtimeManager: { subscribe: mockRealtimeSubscribe },
  tenantQuery: mockTenantQuery
}));

vi.mock("../../../hooks/useRealtimeSubscription", () => ({
  useRealtimeSubscription: mockUseRealtimeSubscription
}));

vi.mock("../../../hooks/useFilters", () => ({
  useFilters: () => ({ filters: {} })
}));

import {
  LedgerRepository,
  LedgerReadException,
  classifyLedgerReadError
} from "../../../repositories/LedgerRepository";
import { useLedgerTransactionsState } from "../../../hooks/useLedgerTransactions";
import {
  ANALYTICS_LEDGER_LIMIT,
  buildAnalyticsLedgerQuery,
  sortAnalyticsLedgerTransactions
} from "../../../hooks/useAnalyticsSubscriptions";
import {
  canMountGlobalLedgerListener,
  useRealtimeEnterpriseSync
} from "../../../hooks/useRealtimeEnterpriseSync";
import { MasterDataSynchronizationService } from "../../../domains/organization/services/MasterDataSynchronizationService";

describe("Gate 15A — Financial Data Reliability & Employee Listener Hardening (O-01..O-04)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("O-01: Firestore Error Transparency (LedgerRepository & useLedgerTransactionsState)", () => {
    it("returns transactions on success and empty array on genuinely empty collection", async () => {
      mockGetDocs.mockResolvedValueOnce({
        empty: false,
        docs: [
          {
            id: "tx_1",
            data: () => ({
              business_id: "biz_a",
              date: "2026-12-15",
              amount: 500,
              type: "INCOME",
              status: "POSTED"
            })
          }
        ]
      });
      const res = await LedgerRepository.listByBusiness("biz_a");
      expect(res).toHaveLength(1);
      expect(res[0].id).toBe("tx_1");

      mockGetDocs.mockResolvedValueOnce({ empty: true, docs: [] });
      const emptyRes = await LedgerRepository.listByBusiness("biz_a");
      expect(emptyRes).toEqual([]);
    });

    it("throws structured LedgerReadException on permission-denied, unauthenticated, network, and unexpected errors (never silent [])", async () => {
      const cases = [
        { err: Object.assign(new Error("Missing or insufficient permissions"), { code: "permission-denied" }), expectedCat: "PERMISSION_DENIED", retryable: false },
        { err: Object.assign(new Error("User unauthenticated"), { code: "unauthenticated" }), expectedCat: "UNAUTHENTICATED", retryable: false },
        { err: Object.assign(new Error("Backend unavailable"), { code: "unavailable" }), expectedCat: "NETWORK", retryable: true },
        { err: new Error("Internal secret token=xyz_leak"), expectedCat: "UNEXPECTED", retryable: true }
      ];

      for (const c of cases) {
        mockGetDocs.mockRejectedValueOnce(c.err);
        await expect(LedgerRepository.listByBusiness("biz_a")).rejects.toBeInstanceOf(LedgerReadException);

        mockGetDocs.mockRejectedValueOnce(c.err);
        try {
          await LedgerRepository.listByBusiness("biz_a");
          expect.unreachable("Should have thrown");
        } catch (thrown: any) {
          expect(thrown.category).toBe(c.expectedCat);
          expect(thrown.retryable).toBe(c.retryable);
          expect(thrown.message).not.toContain("xyz_leak");
        }
      }
    });

    it("useLedgerTransactionsState distinguishes error from empty state and supports retry", () => {
      const mockRefresh = vi.fn();
      mockUseRealtimeSubscription.mockReturnValueOnce({
        data: [],
        loading: false,
        error: Object.assign(new Error("permission-denied"), { code: "permission-denied" }),
        refresh: mockRefresh
      });

      const state = useLedgerTransactionsState("biz_a");
      expect(state.error?.category).toBe("PERMISSION_DENIED");
      expect(state.isEmpty).toBe(false); // Never false empty state on error!
      expect(state.loading).toBe(false);

      state.retry();
      expect(mockRefresh).toHaveBeenCalledTimes(1);

      // Genuine empty state (no error, not loading, 0 items)
      mockUseRealtimeSubscription.mockReturnValueOnce({
        data: [],
        loading: false,
        error: null,
        refresh: mockRefresh
      });
      const emptyState = useLedgerTransactionsState("biz_a");
      expect(emptyState.error).toBeNull();
      expect(emptyState.isEmpty).toBe(true);
    });

    it("classifyLedgerReadError never exposes raw internal strings", () => {
      const classified = classifyLedgerReadError(new Error("Firestore doc /tenants/biz_secret/ledger/123 failed"));
      expect(classified.category).toBe("UNEXPECTED");
      expect(classified.message).not.toContain("biz_secret");
    });
  });

  describe("O-02: Analytics Query Determinism (orderBy date DESC before limit 500)", () => {
    it("builds Analytics ledger query with tenant filter, orderBy(date, desc) BEFORE limit(500)", () => {
      const q = buildAnalyticsLedgerQuery("biz_analytics") as any;
      expect(mockTenantQuery).toHaveBeenCalledTimes(1);
      expect(q.bizId).toBe("biz_analytics");
      expect(q.constraints).toHaveLength(2);
      expect(q.constraints[0]).toEqual({ __type: "orderBy", field: "date", dir: "desc" });
      expect(q.constraints[1]).toEqual({ __type: "limit", n: ANALYTICS_LEDGER_LIMIT });
    });

    it("sorts valid business dates DESC, places missing/malformed dates last, and caps at 500", () => {
      const items: any[] = [
        { id: "tx_invalid", date: "not-a-date" },
        { id: "tx_old", date: "2026-01-10" },
        { id: "tx_missing" },
        { id: "tx_newest", date: "2026-12-15" },
        { id: "tx_mid", date: "2026-06-01T12:00:00.000Z" }
      ];
      const sorted = sortAnalyticsLedgerTransactions(items);
      expect(sorted.map((t) => t.id)).toEqual([
        "tx_newest",
        "tx_mid",
        "tx_old",
        "tx_missing",
        "tx_invalid"
      ]);

      const many = Array.from({ length: 600 }, (_, i) => ({
        id: `tx_${i}`,
        date: "2026-12-15"
      })) as any[];
      expect(sortAnalyticsLedgerTransactions(many)).toHaveLength(500);
    });
  });

  describe("O-03: Employee Listener Isolation (Fail-Closed)", () => {
    it("allows global ledger listener for authorized accounting roles and denies Tellers, EMPLOYEE, empty, and unknown roles", () => {
      for (const allowed of [
        "OWNER",
        "OWNER_ADMIN",
        "ADMIN",
        "MANAGER",
        "ACCOUNTANT",
        "AUDITOR",
        "SUPER_ADMIN"
      ]) {
        expect(canMountGlobalLedgerListener(allowed)).toBe(true);
      }

      for (const denied of [
        "EMPLOYEE",
        "employee",
        "JUNIOR_TELLER",
        "SENIOR_TELLER",
        "HEAD_TELLER",
        "MASTER_HEAD_TELLER",
        "TELLER",
        "HR_PAYROLL",
        "HR_MANAGER",
        "DIRECTOR",
        "",
        null,
        undefined,
        "EXTERNAL_GUEST",
        "UNASSIGNED"
      ]) {
        expect(canMountGlobalLedgerListener(denied)).toBe(false);
      }
    });

    it("useRealtimeEnterpriseSync does NOT mount global ledger_transactions listener for EMPLOYEE or unknown role", () => {
      const makeSetters = () => ({
        setEmployees: vi.fn(),
        setLedgerTransactions: vi.fn(),
        setAttendanceRecords: vi.fn(),
        setPayrollRecords: vi.fn(),
        setEvents: vi.fn(),
        setForensicLogs: vi.fn(),
        setInvitations: vi.fn(),
        onLedgerError: vi.fn()
      });

      // EMPLOYEE -> zero ledger_transactions subscription
      const empSetters = makeSetters();
      useRealtimeEnterpriseSync("biz_a", empSetters, "EMPLOYEE");
      const empKeys = mockRealtimeSubscribe.mock.calls.map((c: any[]) => String(c[0]));
      expect(empKeys.some((k) => k.startsWith("ledger_transactions:"))).toBe(false);
      expect(empSetters.setLedgerTransactions).toHaveBeenCalledWith([]);

      // Unknown role -> fail-closed, zero ledger_transactions subscription
      mockRealtimeSubscribe.mockClear();
      const guestSetters = makeSetters();
      useRealtimeEnterpriseSync("biz_a", guestSetters, "EXTERNAL_GUEST");
      const guestKeys = mockRealtimeSubscribe.mock.calls.map((c: any[]) => String(c[0]));
      expect(guestKeys.some((k) => k.startsWith("ledger_transactions:"))).toBe(false);

      // AUDITOR -> mounts global ledger_transactions listener
      mockRealtimeSubscribe.mockClear();
      const audSetters = makeSetters();
      useRealtimeEnterpriseSync("biz_a", audSetters, "AUDITOR");
      const audKeys = mockRealtimeSubscribe.mock.calls.map((c: any[]) => String(c[0]));
      expect(audKeys.some((k) => k.startsWith("ledger_transactions:biz_a"))).toBe(true);
    });
  });

  describe("O-04: MasterDataSynchronizationService Canonical Tenant Field Consistency", () => {
    it("fails closed when businessId is empty (zero Firestore calls)", async () => {
      await expect(
        MasterDataSynchronizationService.fetchTenantScopedDocs("ledger_transactions", "")
      ).rejects.toThrow(/TENANT_ID_REQUIRED/);
      await expect(
        MasterDataSynchronizationService.fetchTenantScopedDocs("ledger_transactions", "   ")
      ).rejects.toThrow(/TENANT_ID_REQUIRED/);
      expect(mockGetDocs).not.toHaveBeenCalled();
    });

    it("queries canonical business_id first and filters out any cross-tenant document defensively", async () => {
      mockGetDocs.mockResolvedValueOnce({
        empty: false,
        docs: [
          { id: "tx_a", data: () => ({ business_id: "biz_a" }) },
          { id: "tx_leak", data: () => ({ business_id: "biz_other" }) }
        ]
      });

      const docs = await MasterDataSynchronizationService.fetchTenantScopedDocs("ledger_transactions", "biz_a");
      expect(mockWhere).toHaveBeenCalledWith("business_id", "==", "biz_a");
      expect(mockGetDocs).toHaveBeenCalledTimes(1); // No wasted fallback query!
      expect(docs.map((d) => d.id)).toEqual(["tx_a"]);
    });

    it("falls back to legacy businessId only when canonical business_id query is empty", async () => {
      mockGetDocs
        .mockResolvedValueOnce({ empty: true, docs: [] })
        .mockResolvedValueOnce({
          empty: false,
          docs: [{ id: "tx_legacy", data: () => ({ businessId: "biz_a" }) }]
        });

      const docs = await MasterDataSynchronizationService.fetchTenantScopedDocs("ledger_transactions", "biz_a");
      expect(mockGetDocs).toHaveBeenCalledTimes(2);
      expect(mockWhere).toHaveBeenNthCalledWith(1, "business_id", "==", "biz_a");
      expect(mockWhere).toHaveBeenNthCalledWith(2, "businessId", "==", "biz_a");
      expect(docs.map((d) => d.id)).toEqual(["tx_legacy"]);
    });
  });
});
