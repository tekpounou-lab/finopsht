import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockGetDocs,
  mockGetDoc,
  mockSetDoc,
  mockDoc,
  mockCollection,
  mockQuery,
  mockWhere,
  mockLimit,
  mockEventSubscribers,
  mockEventPublish,
} = vi.hoisted(() => {
  const subscribers = new Map<string, Set<(ev: any) => void>>();
  return {
    mockGetDocs: vi.fn(),
    mockGetDoc: vi.fn(),
    mockSetDoc: vi.fn(),
    mockDoc: vi.fn((_db: any, col: string, id: string) => ({ col, id, path: `${col}/${id}` })),
    mockCollection: vi.fn((_db: any, col: string) => ({ col })),
    mockQuery: vi.fn((colRef: any, ...constraints: any[]) => ({ col: colRef.col, constraints })),
    mockWhere: vi.fn((field: string, op: string, value: any) => ({ type: "where", field, op, value })),
    mockLimit: vi.fn((n: number) => ({ type: "limit", n })),
    mockEventSubscribers: subscribers,
    mockEventPublish: vi.fn((ev: any) => {
      const wildcard = subscribers.get("*");
      if (wildcard) {
        wildcard.forEach((cb) => cb(ev));
      }
      const typed = subscribers.get(ev?.type || ev?.eventType);
      if (typed) {
        typed.forEach((cb) => cb(ev));
      }
    }),
  };
});

vi.mock("../../../lib/firebase", () => ({
  db: { __mock: true },
  auth: { currentUser: { uid: "u_tester", email: "tester@finops.local" } },
  handleFirestoreError: vi.fn((err: any) => {
    throw err;
  }),
  OperationType: {
    GET: "GET",
    LIST: "LIST",
    WRITE: "WRITE",
    UPDATE: "UPDATE",
    DELETE: "DELETE",
  },
}));

vi.mock("firebase/firestore", () => ({
  doc: mockDoc,
  collection: mockCollection,
  query: mockQuery,
  where: mockWhere,
  limit: mockLimit,
  getDoc: mockGetDoc,
  getDocs: mockGetDocs,
  setDoc: mockSetDoc,
  updateDoc: vi.fn(),
  deleteDoc: vi.fn(),
  runTransaction: vi.fn(),
  writeBatch: vi.fn(),
  serverTimestamp: vi.fn(() => "SERVER_TS"),
}));

vi.mock("../../../modules/runtime/EventBus", () => ({
  EventBus: {
    subscribe: vi.fn((eventType: string, cb: (ev: any) => void) => {
      if (!mockEventSubscribers.has(eventType)) {
        mockEventSubscribers.set(eventType, new Set());
      }
      mockEventSubscribers.get(eventType)!.add(cb);
      return () => {
        mockEventSubscribers.get(eventType)?.delete(cb);
      };
    }),
    createEvent: vi.fn((e: any) => e),
    publish: mockEventPublish,
  },
}));

vi.mock("../../../services/audit/EmployeeAuditService", () => ({
  EmployeeAuditService: {
    logTransition: vi.fn().mockResolvedValue(undefined),
  },
}));

import { PayrollLockService } from "../../../services/payroll/PayrollLockService";
import { FirestoreReadTelemetry } from "../../../services/observability/FirestoreReadTelemetry";
import { AttendanceRepository } from "../../../repositories/AttendanceRepository";
import { ScheduleRepository } from "../../../repositories/ScheduleRepository";
import { LeaveRepository } from "../../../repositories/LeaveRepository";
import { PayrollRepository } from "../../../repositories/PayrollRepository";
import { ServerAttendanceService } from "../../../domains/attendance/ServerAttendanceService";
import { PayrollSealingAdminService } from "../../../domains/payroll/services/PayrollSealingAdminService";
import { PayrollReversalAdminService } from "../../../domains/payroll/services/PayrollReversalAdminService";
import { EventBus } from "../../../modules/runtime/EventBus";

function makeQuotaError(detail = "Free daily read units per project exceeded") {
  const err: any = new Error(`Quota limit exceeded. ${detail}`);
  err.code = "resource-exhausted";
  return err;
}

function makeFirestoreError(code: string, message: string) {
  const err: any = new Error(message);
  err.code = code;
  return err;
}

function makeFakeAdminDb(
  store: Map<string, Record<string, any>>,
  options: {
    onQuery?: (col: string, filters: any[], selected?: string[], limitN?: number) => void;
    failWithQuota?: boolean;
    failWithError?: (col: string, filters: any[]) => Error | null;
  } = {}
) {
  let txWrites = 0;

  const evalQuery = (colName: string, filters: any[], limitN?: number, selected?: string[]) => {
    options.onQuery?.(colName, filters, selected, limitN);
    if (options.failWithQuota) {
      throw makeQuotaError("Simulated Admin SDK quota exhaustion");
    }
    const injectedErr = options.failWithError?.(colName, filters);
    if (injectedErr) {
      throw injectedErr;
    }
    const docs: any[] = [];
    for (const [path, data] of store.entries()) {
      if (!path.startsWith(`${colName}/`)) continue;
      let ok = true;
      for (const f of filters) {
        const val = data?.[f.field];
        if (f.op === "==" && val !== f.value) {
          ok = false;
          break;
        }
        if (f.op === "in" && (!Array.isArray(f.value) || !f.value.includes(val))) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const id = path.slice(colName.length + 1);
        docs.push({ id, exists: true, data: () => ({ ...data }) });
      }
    }
    const sliced = typeof limitN === "number" ? docs.slice(0, limitN) : docs;
    return { empty: sliced.length === 0, size: sliced.length, docs: sliced };
  };

  const makeCol = (colName: string, filters: any[] = [], limitN?: number, selected?: string[]): any => ({
    __isQuery: true,
    colName,
    filters,
    limitN,
    selected,
    where: (field: string, op: string, value: any) =>
      makeCol(colName, [...filters, { field, op, value }], limitN, selected),
    select: (...fields: string[]) => makeCol(colName, filters, limitN, fields),
    limit: (n: number) => makeCol(colName, filters, n, selected),
    get: async () => evalQuery(colName, filters, limitN, selected),
    doc: (docId: string) => ({
      __isDocRef: true,
      id: docId,
      path: `${colName}/${docId}`,
      get: async () => {
        if (options.failWithQuota) throw makeQuotaError("Simulated Admin SDK doc read quota exhaustion");
        const data = store.get(`${colName}/${docId}`);
        return { id: docId, exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
      },
      set: async (data: any) => {
        txWrites += 1;
        store.set(`${colName}/${docId}`, { ...data });
      },
    }),
  });

  const adminDb: any = {
    collection: (colName: string) => makeCol(colName),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const stagedWrites: Array<() => void> = [];
      const tx = {
        get: async (refOrQuery: any) => {
          if (refOrQuery.__isQuery) {
            return evalQuery(refOrQuery.colName, refOrQuery.filters, refOrQuery.limitN, refOrQuery.selected);
          }
          return refOrQuery.get();
        },
        set: (ref: any, data: any) => {
          stagedWrites.push(() => {
            txWrites += 1;
            store.set(ref.path, { ...data });
          });
        },
        update: (ref: any, data: any) => {
          stagedWrites.push(() => {
            txWrites += 1;
            const prev = store.get(ref.path) || {};
            store.set(ref.path, { ...prev, ...data });
          });
        },
        delete: (ref: any) => {
          stagedWrites.push(() => {
            txWrites += 1;
            store.delete(ref.path);
          });
        },
      };
      const result = await fn(tx);
      stagedWrites.forEach((apply) => apply());
      return result;
    },
    getWriteCount: () => txWrites,
  };

  return adminDb;
}

describe("P0 Firestore Quota & Payroll Lock Security Optimization", () => {
  const originalHmacSecret = process.env.FORENSIC_HMAC_SECRET_V2;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_hmac_secret_v2_32_chars_min_length_for_vitest";
    PayrollLockService.invalidateAll();
    ServerAttendanceService.invalidateServerPayrollLockCache();
    FirestoreReadTelemetry.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalHmacSecret === undefined) {
      delete process.env.FORENSIC_HMAC_SECRET_V2;
    } else {
      process.env.FORENSIC_HMAC_SECRET_V2 = originalHmacSecret;
    }
  });

  it("1. Coalesces simultaneous identical payroll lock checks into a SINGLE Firestore lookup (client + server)", async () => {
    let clientQueryCount = 0;
    mockGetDocs.mockImplementation(async (q: any) => {
      clientQueryCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      const isSnake = q.constraints.some((c: any) => c.field === "business_id" && c.value === "biz_coalesce");
      if (isSnake) {
        return {
          empty: false,
          docs: [
            {
              id: "cyc_locked_1",
              data: () => ({
                business_id: "biz_coalesce",
                status: "SEALED",
                startDate: "2026-03-01",
                endDate: "2026-03-15",
                cycleName: "Mars Q1",
              }),
            },
          ],
        };
      }
      return { empty: true, docs: [] };
    });

    // Fire 12 concurrent identical verifications for an open date in April
    await Promise.all(
      Array.from({ length: 12 }, () =>
        PayrollLockService.verifyDateUnlocked("biz_coalesce", "2026-04-05", {
          operation: "attendance.verifyPeriodLock",
        })
      )
    );

    // Dual-schema completeness executes 1 canonical business_id + 1 legacy businessId query in parallel (2 total, NOT 24!)
    expect(clientQueryCount).toBe(2);

    // Next 5 sequential calls within 30s TTL must hit cache -> 0 additional Firestore queries
    for (let i = 0; i < 5; i++) {
      await PayrollLockService.verifyDateUnlocked("biz_coalesce", "2026-04-06");
    }
    expect(clientQueryCount).toBe(2);

    const clientSnap = FirestoreReadTelemetry.getSnapshot();
    expect(clientSnap.payrollLock.firestoreQueries).toBe(2);
    expect(clientSnap.payrollLock.inFlightCoalesced).toBe(11);
    expect(clientSnap.payrollLock.cacheHits).toBe(5);
    expect(clientSnap.payrollLock.redundantQueriesPrevented).toBe(16);

    // Server-side non-transactional coalescing + projection check
    let serverQueries = 0;
    let lastProjection: string[] | undefined;
    const store = new Map<string, Record<string, any>>([
      [
        "payroll_cycles/cyc_srv_1",
        {
          business_id: "biz_srv",
          status: "LOCKED",
          startDate: "2026-03-01",
          endDate: "2026-03-15",
        },
      ],
    ]);
    const adminDb = makeFakeAdminDb(store, {
      onQuery: (_col, _filters, selected) => {
        serverQueries += 1;
        lastProjection = selected;
      },
    });

    await Promise.all(
      Array.from({ length: 10 }, () =>
        ServerAttendanceService.verifyPayrollPeriodUnlocked(adminDb, "biz_srv", "2026-04-10")
      )
    );

    // 10 concurrent checks coalesced into 1 dual-schema lookup (business_id + businessId = 2 queries total, NOT 20)
    expect(serverQueries).toBe(2);
    expect(lastProjection).toContain("status");
    expect(lastProjection).toContain("startDate");
    expect(lastProjection).toContain("endDate");
  });

  it("2. Executes only ONE dual-schema payroll-cycle lookup for multi-date batch operations (client batch + server transaction)", async () => {
    let clientQueryCount = 0;
    mockGetDocs.mockImplementation(async (q: any) => {
      clientQueryCount += 1;
      const isSnake = q.constraints.some((c: any) => c.field === "business_id");
      if (!isSnake) return { empty: true, docs: [] };
      return {
        empty: false,
        docs: [
          {
            id: "cyc_jan",
            data: () => ({
              business_id: "biz_batch",
              status: "SEALED",
              startDate: "2026-01-01",
              endDate: "2026-01-15",
            }),
          },
        ],
      };
    });

    // Verify 10 distinct open dates in one batch call -> 1 dual-schema lookup (2 queries total, NOT 20!)
    const dates = Array.from({ length: 10 }, (_, idx) => `2026-05-${String(idx + 1).padStart(2, "0")}`);
    await PayrollLockService.verifyDatesUnlocked("biz_batch", dates);
    expect(clientQueryCount).toBe(2);

    // Server transactional multi-date batch check (15 unique dates -> 1 dual-schema transactional lookup = 2 queries, NOT 30)
    let serverTxQueries = 0;
    const store = new Map<string, Record<string, any>>([
      [
        "payroll_cycles/cyc_tx_1",
        {
          business_id: "biz_tx_batch",
          status: "SEALED",
          startDate: "2026-01-01",
          endDate: "2026-01-15",
        },
      ],
    ]);
    const adminDb = makeFakeAdminDb(store, {
      onQuery: () => {
        serverTxQueries += 1;
      },
    });

    const txDates = Array.from({ length: 15 }, (_, idx) => `2026-06-${String(idx + 1).padStart(2, "0")}`);
    await adminDb.runTransaction(async (tx: any) => {
      await ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction(
        tx,
        adminDb,
        "biz_tx_batch",
        txDates,
        "/api/attendance/bulk-import"
      );
    });

    expect(serverTxQueries).toBe(2);
    const snap = FirestoreReadTelemetry.getSnapshot();
    expect(snap.byEndpoint["/api/attendance/bulk-import"]?.firestoreQueries).toBe(2);
  });

  it("3. Immediately invalidates cache on payroll lock/seal/reversal mutation (explicit + EventBus)", async () => {
    let isSealed = false;
    mockGetDocs.mockImplementation(async () => {
      if (!isSealed) {
        return { empty: true, docs: [] };
      }
      return {
        empty: false,
        docs: [
          {
            id: "cyc_apr",
            data: () => ({
              business_id: "biz_inv",
              status: "SEALED",
              startDate: "2026-04-01",
              endDate: "2026-04-15",
              cycleName: "Avril Q1",
            }),
          },
        ],
      };
    });

    // Initially open -> succeeds & caches empty list
    await expect(PayrollLockService.verifyDateUnlocked("biz_inv", "2026-04-10")).resolves.toBeUndefined();
    expect(PayrollLockService.getCacheMetadata("biz_inv").cached).toBe(true);

    // Cycle gets sealed and EventBus emits PAYROLL_CYCLE_SEALED
    isSealed = true;
    EventBus.publish({
      type: "PAYROLL_CYCLE_SEALED",
      businessId: "biz_inv",
      payload: { cycleId: "cyc_apr", business_id: "biz_inv" },
    } as any);

    expect(PayrollLockService.getCacheMetadata("biz_inv").cached).toBe(false);

    // Next check MUST hit Firestore and reject the now-sealed date immediately!
    await expect(PayrollLockService.verifyDateUnlocked("biz_inv", "2026-04-10")).rejects.toThrow(
      /Période verrouillée/i
    );

    // Server cache invalidation test
    const store = new Map<string, Record<string, any>>();
    const adminDb = makeFakeAdminDb(store);
    await expect(
      ServerAttendanceService.verifyPayrollPeriodUnlocked(adminDb, "biz_srv_inv", "2026-04-10")
    ).resolves.toBeUndefined();

    // Seal cycle in store and invalidate server cache
    store.set("payroll_cycles/cyc_srv_sealed", {
      business_id: "biz_srv_inv",
      status: "SEALED",
      startDate: "2026-04-01",
      endDate: "2026-04-15",
    });
    ServerAttendanceService.invalidateServerPayrollLockCache("biz_srv_inv");

    await expect(
      ServerAttendanceService.verifyPayrollPeriodUnlocked(adminDb, "biz_srv_inv", "2026-04-10")
    ).rejects.toThrow(/verrouillée/i);
  });

  it("4. Enforces strict multi-tenant isolation (no cross-tenant cache or snapshot leakage)", async () => {
    mockGetDocs.mockImplementation(async (q: any) => {
      const bizFilter = q.constraints.find((c: any) => c.field === "business_id" || c.field === "businessId");
      if (bizFilter?.value === "biz_A") {
        return {
          empty: false,
          docs: [
            {
              id: "cyc_A_locked",
              data: () => ({
                business_id: "biz_A",
                status: "SEALED",
                startDate: "2026-04-01",
                endDate: "2026-04-15",
              }),
            },
          ],
        };
      }
      // Simulate a misbehaving snapshot leaking a biz_A doc into biz_B query
      return {
        empty: false,
        docs: [
          {
            id: "cyc_A_leaked",
            data: () => ({
              business_id: "biz_A",
              status: "SEALED",
              startDate: "2026-04-01",
              endDate: "2026-04-15",
            }),
          },
        ],
      };
    });

    // biz_A is blocked on 2026-04-10
    await expect(PayrollLockService.verifyDateUnlocked("biz_A", "2026-04-10")).rejects.toThrow(
      /Période verrouillée/i
    );

    // biz_B is NOT blocked by biz_A's cache OR leaked doc
    await expect(PayrollLockService.verifyDateUnlocked("biz_B", "2026-04-10")).resolves.toBeUndefined();
  });

  it("5. Enforces strict payroll period isolation (Period 1 locked does not block Period 2)", async () => {
    mockGetDocs.mockResolvedValue({
      empty: false,
      docs: [
        {
          id: "cyc_p1",
          data: () => ({
            business_id: "biz_period",
            status: "LOCKED",
            startDate: "2026-04-01",
            endDate: "2026-04-15",
            cycleName: "Avril Q1",
          }),
        },
      ],
    });

    // Period 1 date blocked
    await expect(PayrollLockService.verifyDateUnlocked("biz_period", "2026-04-15")).rejects.toThrow(
      /Période verrouillée/i
    );
    // Period 1 leave overlap blocked
    await expect(
      PayrollLockService.verifyDateRangeUnlocked("biz_period", "2026-04-14", "2026-04-18")
    ).rejects.toThrow(/Période verrouillée/i);

    // Period 2 date allowed (reusing cached descriptor)
    await expect(PayrollLockService.verifyDateUnlocked("biz_period", "2026-04-16")).resolves.toBeUndefined();
    await expect(
      PayrollLockService.verifyDateRangeUnlocked("biz_period", "2026-04-16", "2026-04-20")
    ).resolves.toBeUndefined();
  });

  it("6. Strictly fails closed on Quota limit exceeded across Attendance, Leaves, Schedules, PayrollRepository, and Server API", async () => {
    mockGetDocs.mockRejectedValue(makeQuotaError());
    mockGetDoc.mockImplementation(async (ref: any) => {
      if (ref.col === "employees") {
        return {
          exists: () => true,
          data: () => ({ id: "emp_1", status: "ACTIVE", isActive: true, business_id: "biz_quota" }),
        };
      }
      throw makeQuotaError();
    });

    // a) Client PayrollLockService
    await expect(PayrollLockService.verifyDateUnlocked("biz_quota", "2026-04-10")).rejects.toThrow(
      /fail-closed.*Quota limit exceeded/i
    );

    // b) AttendanceRepository
    await expect(AttendanceRepository.verifyPeriodLock("biz_quota", "2026-04-10")).rejects.toThrow(
      /fail-closed.*Quota limit exceeded/i
    );

    // c) ScheduleRepository
    await expect(ScheduleRepository.verifyPeriodLock("biz_quota", "2026-04-10")).rejects.toThrow(
      /fail-closed.*Quota limit exceeded/i
    );

    // d) LeaveRepository (was previously fail-open, MUST now fail closed!)
    await expect(
      LeaveRepository.createLeaveRequest(
        {
          employeeId: "emp_1",
          employeeName: "Test Staff",
          business_id: "biz_quota",
          type: "ANNUAL",
          status: "PENDING",
          startDate: "2026-04-10",
          endDate: "2026-04-12",
          reason: "Vacances",
        },
        { id: "emp_1", name: "Test Staff", role: "EMPLOYEE" }
      )
    ).rejects.toThrow(/fail-closed.*Quota limit exceeded/i);
    expect(mockSetDoc).not.toHaveBeenCalled();

    // e) PayrollRepository.updateCycle & deleteCycle immutability checks MUST fail-closed on quota error!
    await expect(
      PayrollRepository.updateCycle("cyc_q1", { business_id: "biz_quota", cycleName: "Tampered" })
    ).rejects.toThrow(/fail-closed.*Quota limit exceeded/i);
    await expect(PayrollRepository.deleteCycle("cyc_q1", "biz_quota", "u_1")).rejects.toThrow(
      /fail-closed.*Quota limit exceeded/i
    );
    expect(mockSetDoc).not.toHaveBeenCalled();

    // f) ServerAttendanceService non-transactional + transactional
    const quotaAdminDb = makeFakeAdminDb(new Map(), { failWithQuota: true });
    await expect(
      ServerAttendanceService.verifyPayrollPeriodUnlocked(quotaAdminDb, "biz_quota", "2026-04-10")
    ).rejects.toThrow(/Quota limit exceeded/i);
    await expect(
      quotaAdminDb.runTransaction((tx: any) =>
        ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction(tx, quotaAdminDb, "biz_quota", [
          "2026-04-10",
        ])
      )
    ).rejects.toThrow(/Quota limit exceeded/i);

    const snap = FirestoreReadTelemetry.getSnapshot();
    expect(snap.payrollLock.quotaFailures).toBeGreaterThanOrEqual(6);
    expect(snap.totals.quotaFailureRate).toBeGreaterThan(0);
  });

  it("7. Refuses payroll sealing/finalization (fail-closed, 0 writes) when Firestore hits Quota limit exceeded", async () => {
    const store = new Map<string, Record<string, any>>([
      [
        "payroll_cycles/cyc_seal_quota",
        {
          id: "cyc_seal_quota",
          business_id: "biz_seal",
          status: "CALCULATED",
          startDate: "2026-04-01",
          endDate: "2026-04-15",
          currency: "HTG",
          generated_by: "maker_uid",
        },
      ],
    ]);

    const quotaAdminDb = makeFakeAdminDb(store, { failWithQuota: true });

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb: quotaAdminDb,
        actor: {
          uid: "checker_uid",
          email: "owner@finops.local",
          role: "OWNER",
          business_id: "biz_seal",
          accountStatus: "ACTIVE",
          isSuperAdmin: false,
        } as any,
        cycleId: "cyc_seal_quota",
        idempotencyKey: "seal_quota_test_1",
        body: {
          businessId: "biz_seal",
          records: [
            {
              id: "rec_1",
              business_id: "biz_seal",
              employeeId: "emp_1",
              grossSalary: 10000,
              netPaid: 9000,
            },
          ],
        },
      })
    ).rejects.toThrow(/Quota limit exceeded/i);

    // Zero writes must have been committed
    expect(quotaAdminDb.getWriteCount()).toBe(0);
    expect(store.get("payroll_cycles/cyc_seal_quota")?.status).toBe("CALCULATED");
  });

  it("8. Re-verifies authoritatively against Firestore after cache TTL expiration", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T10:00:00.000Z"));

    let lockedNow = false;
    let queryCount = 0;
    mockGetDocs.mockImplementation(async () => {
      queryCount += 1;
      if (!lockedNow) {
        return {
          empty: false,
          docs: [
            {
              id: "cyc_old",
              data: () => ({
                business_id: "biz_ttl",
                status: "SEALED",
                startDate: "2026-01-01",
                endDate: "2026-01-15",
              }),
            },
          ],
        };
      }
      return {
        empty: false,
        docs: [
          {
            id: "cyc_apr_new",
            data: () => ({
              business_id: "biz_ttl",
              status: "LOCKED",
              startDate: "2026-04-01",
              endDate: "2026-04-15",
            }),
          },
        ],
      };
    });

    // t=0: unlocked -> 1 dual-schema fetch (2 queries: business_id + businessId)
    await expect(PayrollLockService.verifyDateUnlocked("biz_ttl", "2026-04-10")).resolves.toBeUndefined();
    expect(queryCount).toBe(2);

    // t=20s (within 30s TTL): cache hit -> still 2 queries
    lockedNow = true;
    vi.advanceTimersByTime(20_000);
    await expect(PayrollLockService.verifyDateUnlocked("biz_ttl", "2026-04-10")).resolves.toBeUndefined();
    expect(queryCount).toBe(2);

    // t=31s (past 30s TTL): MUST re-query Firestore and reject newly locked cycle!
    vi.advanceTimersByTime(11_000);
    await expect(PayrollLockService.verifyDateUnlocked("biz_ttl", "2026-04-10")).rejects.toThrow(
      /Période verrouillée/i
    );
    expect(queryCount).toBe(4);
  });

  it("9. Records PII-free, secret-free, process-local telemetry with sanitized labels", () => {
    FirestoreReadTelemetry.record({
      operation: "verify user@secret.com Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      endpoint: "/api/payroll/cycles/0123456789abcdef0123456789abcdef/seal",
      collection: "payroll_cycles",
      outcome: "FIRESTORE_READ",
      firestoreQueries: 1,
      docsRead: 2,
      durationMs: 12.5,
      isPayrollLock: true,
    });

    const snap = FirestoreReadTelemetry.getSnapshot();
    const serialized = JSON.stringify(snap);

    expect(snap.scope).toBe("PROCESS_LOCAL_INSTRUMENTATION");
    expect(serialized).not.toContain("user@secret.com");
    expect(serialized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(serialized).toContain("[redacted_email]");
    expect(serialized).toContain("[redacted_token]");
    expect(snap.totals.docsRead).toBe(2);
  });

  it("10. Safely falls back to bounded single-field query ONLY on missing composite index while still blocking locked periods", async () => {
    let calls = 0;
    mockGetDocs.mockImplementation(async (q: any) => {
      calls += 1;
      const hasStatusIn = q.constraints.some((c: any) => c.field === "status" && c.op === "in");
      if (hasStatusIn) {
        const idxErr: any = new Error("The query requires an index.");
        idxErr.code = "failed-precondition";
        throw idxErr;
      }
      const isSnake = q.constraints.some((c: any) => c.field === "business_id");
      if (!isSnake) return { empty: true, docs: [] };
      // Bounded single-field fallback returns both DRAFT and SEALED docs; service filters in memory
      return {
        empty: false,
        docs: [
          {
            id: "cyc_draft",
            data: () => ({
              business_id: "biz_idx",
              status: "DRAFT",
              startDate: "2026-05-01",
              endDate: "2026-05-15",
            }),
          },
          {
            id: "cyc_sealed",
            data: () => ({
              business_id: "biz_idx",
              status: "SEALED",
              startDate: "2026-04-01",
              endDate: "2026-04-15",
              cycleName: "Avril Q1",
            }),
          },
        ],
      };
    });

    // Sealed period MUST still be blocked via bounded single-field fallback
    await expect(PayrollLockService.verifyDateUnlocked("biz_idx", "2026-04-10")).rejects.toThrow(
      /Période verrouillée/i
    );
    // 2 failed composite queries (business_id + businessId) + 2 bounded single-field fallback queries
    expect(calls).toBe(4);

    // Draft period is allowed from cached complete result (0 additional queries)
    await expect(PayrollLockService.verifyDateUnlocked("biz_idx", "2026-05-10")).resolves.toBeUndefined();
    expect(calls).toBe(4);
  });

  // =========================================================================
  // FINAL P0 SECURITY GATE: TRUNCATION BOUNDARIES, MIXED SCHEMA & TRANSACTIONS
  // =========================================================================

  function generateLockedCycles(businessId: string, count: number, startYear = 2015) {
    const cycles: Array<{ id: string; data: Record<string, any> }> = [];
    for (let i = 0; i < count; i++) {
      const year = startYear + Math.floor(i / 12);
      const month = (i % 12) + 1;
      const mm = String(month).padStart(2, "0");
      cycles.push({
        id: `cyc_${businessId}_${String(i + 1).padStart(3, "0")}`,
        data: {
          business_id: businessId,
          status: "SEALED",
          startDate: `${year}-${mm}-01`,
          endDate: `${year}-${mm}-15`,
          cycleName: `Cycle #${i + 1}`,
        },
      });
    }
    return cycles;
  }

  function wireClientMockWithCycles(cycles: Array<{ id: string; data: Record<string, any> }>) {
    mockGetDocs.mockImplementation(async (q: any) => {
      const limitConstraint = q.constraints.find((c: any) => c.type === "limit");
      const limitN = typeof limitConstraint?.n === "number" ? limitConstraint.n : undefined;
      const matching = cycles.filter((c) => {
        for (const constraint of q.constraints) {
          if (constraint.type !== "where") continue;
          const val = c.data[constraint.field];
          if (constraint.op === "==" && val !== constraint.value) return false;
          if (constraint.op === "in" && (!Array.isArray(constraint.value) || !constraint.value.includes(val))) {
            return false;
          }
        }
        return true;
      });
      const sliced = typeof limitN === "number" ? matching.slice(0, limitN) : matching;
      return {
        empty: sliced.length === 0,
        size: sliced.length,
        docs: sliced.map((c) => ({ id: c.id, data: () => ({ ...c.data }) })),
      };
    });
  }

  it("11. Proves completeness at 99 and 100 locked cycles (open date allowed, cycle #100 locked) on client + server transaction", async () => {
    for (const count of [99, 100]) {
      PayrollLockService.invalidateAll();
      ServerAttendanceService.invalidateServerPayrollLockCache();

      const bizId = `biz_complete_${count}`;
      const cycles = generateLockedCycles(bizId, count);
      const lastCycle = cycles[count - 1];
      wireClientMockWithCycles(cycles);

      // Client: date outside all locked cycles is allowed (completeness mathematically proven since returned <= 100 < sentinel 101)
      await expect(PayrollLockService.verifyDateUnlocked(bizId, "2099-06-10")).resolves.toBeUndefined();
      // Client: date inside the very last locked cycle (#99 or #100) MUST be rejected
      await expect(PayrollLockService.verifyDateUnlocked(bizId, lastCycle.data.startDate)).rejects.toThrow(
        /Période verrouillée/i
      );

      // Server transactional: identical guarantee
      const store = new Map<string, Record<string, any>>();
      for (const c of cycles) store.set(`payroll_cycles/${c.id}`, c.data);
      const adminDb = makeFakeAdminDb(store);

      await expect(
        adminDb.runTransaction((tx: any) =>
          ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction(tx, adminDb, bizId, ["2099-06-10"])
        )
      ).resolves.toBeUndefined();

      await expect(
        adminDb.runTransaction((tx: any) =>
          ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction(tx, adminDb, bizId, [
            lastCycle.data.startDate,
          ])
        )
      ).rejects.toThrow(/verrouillée/i);
    }
  });

  it("12. Detects truncation explicitly at 101 locked cycles, refuses open dates fail-closed, and NEVER caches truncated results", async () => {
    const bizId = "biz_trunc_101";
    const cycles = generateLockedCycles(bizId, 101);
    wireClientMockWithCycles(cycles);

    // Client: date matching cycle #1 (within returned docs) is rejected as locked
    await expect(PayrollLockService.verifyDateUnlocked(bizId, cycles[0].data.startDate)).rejects.toThrow(
      /Période verrouillée/i
    );
    // Truncated result MUST NOT be cached
    expect(PayrollLockService.getCacheMetadata(bizId).cached).toBe(false);

    // Client: date NOT in first 100 docs MUST BE REFUSED fail-closed (never concluded open!)
    await expect(PayrollLockService.verifyDateUnlocked(bizId, "2099-06-10")).rejects.toThrow(
      /fail-closed.*tronqué/i
    );
    expect(PayrollLockService.getCacheMetadata(bizId).cached).toBe(false);

    // Client: getLockedCycles() also fails closed on truncation
    await expect(PayrollLockService.getLockedCycles(bizId)).rejects.toThrow(/fail-closed.*tronqué/i);

    // Server transactional & non-transactional: MUST refuse fail-closed with PAYROLL_LOCK_TRUNCATED
    const store = new Map<string, Record<string, any>>();
    for (const c of cycles) store.set(`payroll_cycles/${c.id}`, c.data);
    const adminDb = makeFakeAdminDb(store);

    await expect(
      adminDb.runTransaction((tx: any) =>
        ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction(tx, adminDb, bizId, ["2099-06-10"])
      )
    ).rejects.toThrow(/tronqué|fail-closed/i);

    await expect(
      ServerAttendanceService.verifyPayrollPeriodUnlocked(adminDb, bizId, "2099-06-10")
    ).rejects.toThrow(/tronqué|fail-closed/i);
  });

  it("13. Refuses target locked period at position #115 of 120 cycles (beyond limit 100) fail-closed with 0 writes across client and server mutations", async () => {
    const bizId = "biz_trunc_120";
    const cycles = generateLockedCycles(bizId, 120);
    // Cycle #115 is well beyond the 100-doc cutoff; target date falls inside cycle #115
    const cycle115 = cycles[114];
    const targetLockedDate = cycle115.data.startDate;
    wireClientMockWithCycles(cycles);

    // 1) Client PayrollLockService MUST NOT conclude open -> must fail closed!
    await expect(PayrollLockService.verifyDateUnlocked(bizId, targetLockedDate)).rejects.toThrow(
      /fail-closed.*tronqué/i
    );

    // 2) Server transactional verification + overrideAttendanceWithAdmin + bulkImportAttendanceWithAdmin -> fail-closed, 0 writes!
    const store = new Map<string, Record<string, any>>([
      ["users/u_owner_120", { uid: "u_owner_120", role: "OWNER", business_id: bizId, status: "ACTIVE" }],
      [
        "employees/emp_120",
        { id: "emp_120", name: "Alice 120", business_id: bizId, branchId: "br_1", status: "ACTIVE" },
      ],
    ]);
    for (const c of cycles) store.set(`payroll_cycles/${c.id}`, c.data);
    const adminDb = makeFakeAdminDb(store);
    const ownerActor: any = {
      uid: "u_owner_120",
      email: "owner@120.local",
      role: "OWNER",
      business_id: bizId,
      isSuperAdmin: false,
    };

    await expect(
      adminDb.runTransaction((tx: any) =>
        ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction(tx, adminDb, bizId, [targetLockedDate])
      )
    ).rejects.toThrow(/tronqué|fail-closed/i);

    await expect(
      ServerAttendanceService.overrideAttendanceWithAdmin(adminDb, ownerActor, {
        employeeId: "emp_120",
        date: targetLockedDate,
        businessId: bizId,
        realHours: 8,
        reason: "Attempt edit on cycle #115",
      })
    ).rejects.toThrow(/tronqué|fail-closed/i);

    await expect(
      ServerAttendanceService.bulkImportAttendanceWithAdmin(adminDb, ownerActor, {
        businessId: bizId,
        records: [{ employeeId: "emp_120", date: targetLockedDate, realHours: 8 }],
      })
    ).rejects.toThrow(/tronqué|fail-closed/i);

    expect(adminDb.getWriteCount()).toBe(0);
  });

  it("14. Eliminates mixed-schema blind spot: detects legacy businessId locked cycle even when canonical business_id has locked cycles", async () => {
    const bizId = "biz_mixed_schema";
    const mixedCycles = [
      {
        id: "cyc_canonical_apr",
        data: {
          business_id: bizId,
          status: "SEALED",
          startDate: "2026-04-01",
          endDate: "2026-04-15",
          cycleName: "Avril Canonical",
        },
      },
      {
        id: "cyc_legacy_mar",
        data: {
          // Legacy doc with ONLY camelCase businessId (no business_id field)
          businessId: bizId,
          status: "LOCKED",
          startDate: "2026-03-01",
          endDate: "2026-03-15",
          cycleName: "Mars Legacy",
        },
      },
    ];
    wireClientMockWithCycles(mixedCycles);

    // Client MUST reject BOTH April (canonical) AND March (legacy businessId-only)
    await expect(PayrollLockService.verifyDateUnlocked(bizId, "2026-04-10")).rejects.toThrow(
      /Période verrouillée/i
    );
    await expect(PayrollLockService.verifyDateUnlocked(bizId, "2026-03-10")).rejects.toThrow(
      /Période verrouillée/i
    );
    await expect(PayrollLockService.verifyDateUnlocked(bizId, "2026-05-10")).resolves.toBeUndefined();

    // Server transactional MUST also reject BOTH April and March
    const store = new Map<string, Record<string, any>>();
    for (const c of mixedCycles) store.set(`payroll_cycles/${c.id}`, c.data);
    const adminDb = makeFakeAdminDb(store);

    await expect(
      adminDb.runTransaction((tx: any) =>
        ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction(tx, adminDb, bizId, ["2026-03-10"])
      )
    ).rejects.toThrow(/verrouillée/i);
  });

  it("15. Enforces non-permissive truncation detection during failed-precondition (missing composite index) fallback on client + server", async () => {
    const bizId = "biz_idx_trunc";
    // 105 DRAFT cycles followed by 1 SEALED cycle at position #106!
    const docs: Array<{ id: string; data: Record<string, any> }> = [];
    for (let i = 0; i < 105; i++) {
      docs.push({
        id: `cyc_draft_${String(i + 1).padStart(3, "0")}`,
        data: {
          business_id: bizId,
          status: "DRAFT",
          startDate: "2020-01-01",
          endDate: "2020-01-15",
        },
      });
    }
    docs.push({
      id: "cyc_sealed_106",
      data: {
        business_id: bizId,
        status: "SEALED",
        startDate: "2026-04-01",
        endDate: "2026-04-15",
      },
    });

    mockGetDocs.mockImplementation(async (q: any) => {
      const hasStatusIn = q.constraints.some((c: any) => c.field === "status" && c.op === "in");
      if (hasStatusIn) {
        throw makeFirestoreError("failed-precondition", "The query requires an index.");
      }
      const isSnake = q.constraints.some((c: any) => c.field === "business_id");
      if (!isSnake) return { empty: true, docs: [] };
      const limitConstraint = q.constraints.find((c: any) => c.type === "limit");
      const sliced = typeof limitConstraint?.n === "number" ? docs.slice(0, limitConstraint.n) : docs;
      return {
        empty: sliced.length === 0,
        size: sliced.length,
        docs: sliced.map((c) => ({ id: c.id, data: () => ({ ...c.data }) })),
      };
    });

    // Even though the first 101 raw docs are all DRAFT (so 0 locked docs after in-memory filter),
    // raw count = 101 > 100 MUST detect truncation and FAIL CLOSED so cycle #106 is NEVER bypassed!
    await expect(PayrollLockService.verifyDateUnlocked(bizId, "2026-04-10")).rejects.toThrow(
      /fail-closed.*tronqué/i
    );

    // Server transactional check under failed-precondition MUST ALSO fail closed!
    const store = new Map<string, Record<string, any>>();
    for (const c of docs) store.set(`payroll_cycles/${c.id}`, c.data);
    const adminDb = makeFakeAdminDb(store, {
      failWithError: (col, filters) => {
        if (col === "payroll_cycles" && filters.some((f) => f.field === "status" && f.op === "in")) {
          return makeFirestoreError("failed-precondition", "The query requires an index.");
        }
        return null;
      },
    });

    await expect(
      adminDb.runTransaction((tx: any) =>
        ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction(tx, adminDb, bizId, ["2026-04-10"])
      )
    ).rejects.toThrow(/tronqué|fail-closed/i);
  });

  it("16. Fails closed on permission-denied across transactions, sealing, reversal (including >500 truncation), and cycle mutations (0 writes)", async () => {
    const bizId = "biz_perm_denied";

    // a) PayrollRepository.updateCycle & deleteCycle fail closed on permission-denied (not swallowed!)
    mockGetDoc.mockRejectedValue(makeFirestoreError("permission-denied", "Missing or insufficient permissions."));
    await expect(
      PayrollRepository.updateCycle("cyc_perm", { business_id: bizId, cycleName: "Tamper" })
    ).rejects.toThrow(/fail-closed/i);
    await expect(PayrollRepository.deleteCycle("cyc_perm", bizId, "u_1")).rejects.toThrow(/fail-closed/i);
    expect(mockSetDoc).not.toHaveBeenCalled();

    // b) ServerAttendanceService transactional lock check fails closed on permission-denied
    const permAdminDb = makeFakeAdminDb(new Map(), {
      failWithError: (col) =>
        col === "payroll_cycles"
          ? makeFirestoreError("permission-denied", "Missing or insufficient permissions.")
          : null,
    });
    await expect(
      permAdminDb.runTransaction((tx: any) =>
        ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction(tx, permAdminDb, bizId, ["2026-04-10"])
      )
    ).rejects.toThrow(/permission|verrouillage/i);

    // c) PayrollSealingAdminService MUST NOT fall back to body.records when payroll_records query hits permission-denied!
    const sealStore = new Map<string, Record<string, any>>([
      [
        "payroll_cycles/cyc_seal_perm",
        {
          id: "cyc_seal_perm",
          business_id: bizId,
          status: "CALCULATED",
          startDate: "2026-04-01",
          endDate: "2026-04-15",
          currency: "HTG",
          generated_by: "maker_uid",
        },
      ],
    ]);
    const sealPermDb = makeFakeAdminDb(sealStore, {
      failWithError: (col) =>
        col === "payroll_records"
          ? makeFirestoreError("permission-denied", "Missing or insufficient permissions on payroll_records.")
          : null,
    });

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb: sealPermDb,
        actor: {
          uid: "checker_uid",
          email: "owner@finops.local",
          role: "OWNER",
          business_id: bizId,
          accountStatus: "ACTIVE",
          isSuperAdmin: false,
        } as any,
        cycleId: "cyc_seal_perm",
        idempotencyKey: "seal_perm_test_1",
        body: {
          businessId: bizId,
          records: [
            { id: "rec_forged", business_id: bizId, employeeId: "emp_1", grossSalary: 1000, netPaid: 900 },
          ],
        },
      })
    ).rejects.toThrow(/Missing or insufficient permissions/i);
    expect(sealPermDb.getWriteCount()).toBe(0);

    // d) PayrollReversalAdminService MUST fail closed when payroll_records exceeds 500 (truncation sentinel 501)
    const revStore = new Map<string, Record<string, any>>([
      [
        "payroll_cycles/cyc_rev_trunc",
        {
          id: "cyc_rev_trunc",
          business_id: bizId,
          status: "SEALED",
          startDate: "2026-04-01",
          endDate: "2026-04-15",
          currency: "HTG",
          sealed_by: "maker_uid",
        },
      ],
    ]);
    for (let i = 0; i < 501; i++) {
      revStore.set(`payroll_records/rec_${i}`, {
        id: `rec_${i}`,
        business_id: bizId,
        payroll_cycle_id: "cyc_rev_trunc",
        cycleId: "cyc_rev_trunc",
        employeeId: `emp_${i}`,
        grossSalary: 1000,
        netPaid: 900,
      });
    }
    const revTruncDb = makeFakeAdminDb(revStore);

    await expect(
      PayrollReversalAdminService.reversePayrollCycle({
        adminDb: revTruncDb,
        actor: {
          uid: "checker_uid",
          email: "owner@finops.local",
          role: "OWNER",
          business_id: bizId,
          accountStatus: "ACTIVE",
          isSuperAdmin: false,
        } as any,
        cycleId: "cyc_rev_trunc",
        idempotencyKey: "rev_trunc_test_1",
        body: { businessId: bizId, reason: "Audit reversal truncation test" },
      })
    ).rejects.toThrow(/500|tronqué|contre-passation/i);
    expect(revTruncDb.getWriteCount()).toBe(0);

    // e) PayrollReversalAdminService MUST fail closed on permission-denied during prepareReads (0 writes)
    const revPermStore = new Map<string, Record<string, any>>([
      [
        "payroll_cycles/cyc_rev_perm",
        {
          id: "cyc_rev_perm",
          business_id: bizId,
          status: "SEALED",
          startDate: "2026-04-01",
          endDate: "2026-04-15",
          currency: "HTG",
          sealed_by: "maker_uid",
        },
      ],
    ]);
    const revPermDb = makeFakeAdminDb(revPermStore, {
      failWithError: (col) =>
        col === "payroll_records"
          ? makeFirestoreError("permission-denied", "Missing or insufficient permissions on payroll_records.")
          : null,
    });
    await expect(
      PayrollReversalAdminService.reversePayrollCycle({
        adminDb: revPermDb,
        actor: {
          uid: "checker_uid",
          email: "owner@finops.local",
          role: "OWNER",
          business_id: bizId,
          accountStatus: "ACTIVE",
          isSuperAdmin: false,
        } as any,
        cycleId: "cyc_rev_perm",
        idempotencyKey: "rev_perm_test_1",
        body: { businessId: bizId, reason: "Audit reversal perm test" },
      })
    ).rejects.toThrow(/Missing or insufficient permissions/i);
    expect(revPermDb.getWriteCount()).toBe(0);
  });

  it("17. Proves stale client cache can NEVER authorize sensitive server writes (override, bulkImport, delete) when period is locked in Firestore", async () => {
    const bizId = "biz_stale_cache";
    // Step 1: Client cache believes 2026-04-10 is OPEN
    mockGetDocs.mockResolvedValue({ empty: true, docs: [] });
    await expect(PayrollLockService.verifyDateUnlocked(bizId, "2026-04-10")).resolves.toBeUndefined();
    expect(PayrollLockService.getCacheMetadata(bizId).cached).toBe(true);

    // Step 2: Another admin locks 2026-04-01..2026-04-15 directly in Firestore (client cache is NOT invalidated)
    const store = new Map<string, Record<string, any>>([
      ["users/u_owner_sc", { uid: "u_owner_sc", role: "OWNER", business_id: bizId, status: "ACTIVE" }],
      [
        "employees/emp_sc",
        { id: "emp_sc", name: "Bob Stale", business_id: bizId, branchId: "br_1", status: "ACTIVE" },
      ],
      [
        "attendance_logs/att_emp_sc_2026-04-10",
        {
          id: "att_emp_sc_2026-04-10",
          employeeId: "emp_sc",
          business_id: bizId,
          date: "2026-04-10",
          realHours: 8,
        },
      ],
      [
        "payroll_cycles/cyc_locked_server",
        {
          id: "cyc_locked_server",
          business_id: bizId,
          status: "SEALED",
          startDate: "2026-04-01",
          endDate: "2026-04-15",
          cycleName: "Avril Scellé",
        },
      ],
    ]);
    const adminDb = makeFakeAdminDb(store);
    const ownerActor: any = {
      uid: "u_owner_sc",
      email: "owner@stale.local",
      role: "OWNER",
      business_id: bizId,
      isSuperAdmin: false,
    };

    // Even while client cache still reports OPEN, all 3 sensitive server write paths MUST read Firestore transactionally & REJECT with 0 writes!
    await expect(
      ServerAttendanceService.overrideAttendanceWithAdmin(adminDb, ownerActor, {
        employeeId: "emp_sc",
        date: "2026-04-10",
        businessId: bizId,
        realHours: 10,
        reason: "Stale client cache attempt",
      })
    ).rejects.toThrow(/verrouillée/i);

    await expect(
      ServerAttendanceService.bulkImportAttendanceWithAdmin(adminDb, ownerActor, {
        businessId: bizId,
        records: [{ employeeId: "emp_sc", date: "2026-04-10", realHours: 10 }],
      })
    ).rejects.toThrow(/verrouillée/i);

    await expect(
      ServerAttendanceService.deleteAttendanceWithAdmin(adminDb, ownerActor, {
        businessId: bizId,
        recordIds: ["att_emp_sc_2026-04-10"],
        reason: "Stale client cache delete attempt",
      })
    ).rejects.toThrow(/verrouillée/i);

    expect(adminDb.getWriteCount()).toBe(0);
    // Record remains intact in Firestore
    expect(store.has("attendance_logs/att_emp_sc_2026-04-10")).toBe(true);
  });
});
