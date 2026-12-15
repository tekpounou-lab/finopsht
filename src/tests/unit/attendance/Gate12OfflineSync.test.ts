import { describe, it, expect, vi } from "vitest";
import {
  syncAttendanceQueue,
  sortOfflineAttendanceQueue,
  type OfflineAttendanceQueueRecord
} from "../../../lib/offlineSync";

/**
 * Strict fake IndexedDB implementing the real browser auto-commit invariant:
 * if any async microtask/macrotask awaits outside IDB while a transaction is open,
 * the transaction closes and subsequent store operations throw TransactionInactiveError.
 */
function createStrictFakeIdb(initialRecords: OfflineAttendanceQueueRecord[]) {
  const storeMap = new Map<string, OfflineAttendanceQueueRecord>();
  initialRecords.forEach((r) => storeMap.set(r.id, structuredClone(r)));
  const txLog: Array<{ mode: string; op: string }> = [];

  const db = {
    transaction: (_storeName: string, mode: "readonly" | "readwrite") => {
      let active = true;
      // Simulate IDB auto-commit on next macrotask turn
      const autoCommitTimer = setTimeout(() => {
        active = false;
      }, 0);

      const assertActive = (op: string) => {
        if (!active) {
          const err = new Error(`TransactionInactiveError: attempted ${op} on auto-committed ${mode} tx`);
          err.name = "TransactionInactiveError";
          throw err;
        }
        txLog.push({ mode, op });
      };

      const done = new Promise<void>((resolve) => {
        queueMicrotask(() => {
          clearTimeout(autoCommitTimer);
          active = false;
          resolve();
        });
      });

      return {
        objectStore: () => ({
          getAll: async () => {
            assertActive("getAll");
            return Array.from(storeMap.values()).map((r) => structuredClone(r));
          },
          delete: async (id: string) => {
            assertActive("delete");
            if (mode !== "readwrite") throw new Error("ReadOnlyError");
            storeMap.delete(id);
          },
          put: async (rec: OfflineAttendanceQueueRecord) => {
            assertActive("put");
            if (mode !== "readwrite") throw new Error("ReadOnlyError");
            storeMap.set(rec.id, structuredClone(rec));
          }
        }),
        done
      };
    },
    delete: async (_store: string, id: string) => {
      storeMap.delete(id);
    },
    put: async (_store: string, rec: OfflineAttendanceQueueRecord) => {
      storeMap.set(rec.id, structuredClone(rec));
    }
  };

  return { db, storeMap, txLog };
}

describe("Gate 12 — Offline Sync Queue Integrity (Zero TransactionInactiveError & Ordering)", () => {
  it("sorts CHECK_IN before CHECK_OUT chronologically even if queued in reverse order or same ms", () => {
    const outFirst: OfflineAttendanceQueueRecord = {
      id: "evt_out",
      business_id: "biz_1",
      employeeId: "emp_1",
      actorId: "uid_1",
      timestamp: "2026-12-15T13:00:00.000Z",
      type: "CHECK_OUT",
      method: "QR",
      syncStatus: "PENDING",
      retryCount: 0,
      localCreatedAt: 1000
    };
    const inSecond: OfflineAttendanceQueueRecord = {
      id: "evt_in",
      business_id: "biz_1",
      employeeId: "emp_1",
      actorId: "uid_1",
      timestamp: "2026-12-15T13:00:00.000Z",
      type: "CHECK_IN",
      method: "QR",
      syncStatus: "PENDING",
      retryCount: 0,
      localCreatedAt: 1000
    };
    const sorted = sortOfflineAttendanceQueue([outFirst, inSecond]);
    expect(sorted.map((r) => r.type)).toEqual(["CHECK_IN", "CHECK_OUT"]);
  });

  it("closes readonly tx before slow HTTP calls, syncs CHECK_IN then CHECK_OUT with offline metadata, and deletes in fresh readwrite txs", async () => {
    const { db, storeMap, txLog } = createStrictFakeIdb([
      {
        id: "evt_2_out",
        business_id: "biz_1",
        employeeId: "emp_1",
        actorId: "uid_1",
        timestamp: "2026-12-15T22:00:00.000Z",
        type: "CHECK_OUT",
        method: "QR",
        syncStatus: "PENDING",
        retryCount: 0,
        localCreatedAt: 2000
      },
      {
        id: "evt_1_in",
        business_id: "biz_1",
        employeeId: "emp_1",
        actorId: "uid_1",
        timestamp: "2026-12-15T13:00:00.000Z",
        type: "CHECK_IN",
        method: "QR",
        syncStatus: "PENDING",
        retryCount: 0,
        localCreatedAt: 1000
      }
    ]);

    const callOrder: string[] = [];
    const checkIn = vi.fn(async (params: any) => {
      // Simulate real async network latency (would cause TransactionInactiveError under legacy single-tx code)
      await new Promise((r) => setTimeout(r, 15));
      callOrder.push("CHECK_IN");
      expect(params.offlineCaptured).toBe(true);
      expect(params.offlineEventId).toBe("evt_1_in");
      expect(params.localCapturedAt).toBe("2026-12-15T13:00:00.000Z");
      expect(params.idempotencyKey).toBe("offline_evt_1_in");
      return { sessionId: "sess_synced_1" };
    });

    const checkOut = vi.fn(async (params: any) => {
      await new Promise((r) => setTimeout(r, 15));
      callOrder.push("CHECK_OUT");
      expect(params.sessionId).toBe("sess_synced_1");
      expect(params.offlineCaptured).toBe(true);
      expect(params.offlineEventId).toBe("evt_2_out");
      return { sessionId: "sess_synced_1" };
    });

    const res = await syncAttendanceQueue({
      db: db as any,
      actorUid: "uid_1",
      attendanceRepository: {
        checkIn,
        checkOut,
        getActiveSession: vi.fn(async () => null)
      }
    });

    expect(callOrder).toEqual(["CHECK_IN", "CHECK_OUT"]);
    expect(res).toEqual({ processed: 2, synced: 2, failed: 0, remaining: 0 });
    expect(storeMap.size).toBe(0);
    expect(txLog[0]).toEqual({ mode: "readonly", op: "getAll" });
    expect(txLog.filter((t) => t.mode === "readwrite" && t.op === "delete")).toHaveLength(2);
  });

  it("preserves failed items with retryCount & errorType on network failure and handles orphan CHECK_OUT without silent drop", async () => {
    const { db, storeMap } = createStrictFakeIdb([
      {
        id: "evt_net_fail",
        business_id: "biz_1",
        employeeId: "emp_1",
        actorId: "uid_1",
        timestamp: "2026-12-15T13:00:00.000Z",
        type: "CHECK_IN",
        method: "QR",
        syncStatus: "PENDING",
        retryCount: 0,
        localCreatedAt: 1000
      },
      {
        id: "evt_orphan_out",
        business_id: "biz_1",
        employeeId: "emp_2",
        actorId: "uid_1",
        timestamp: "2026-12-15T22:00:00.000Z",
        type: "CHECK_OUT",
        method: "QR",
        syncStatus: "PENDING",
        retryCount: 0,
        localCreatedAt: 2000
      }
    ]);

    const res = await syncAttendanceQueue({
      db: db as any,
      actorUid: "uid_1",
      attendanceRepository: {
        checkIn: vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 10));
          throw Object.assign(new Error("Failed to fetch: network timeout"), { code: "unavailable" });
        }),
        checkOut: vi.fn(),
        getActiveSession: vi.fn(async () => null)
      }
    });

    expect(res).toEqual({ processed: 2, synced: 0, failed: 2, remaining: 2 });
    expect(storeMap.size).toBe(2);
    expect(storeMap.get("evt_net_fail")?.syncStatus).toBe("FAILED");
    expect(storeMap.get("evt_net_fail")?.retryCount).toBe(1);
    expect(storeMap.get("evt_net_fail")?.errorType).toBe("NETWORK_ERROR");

    expect(storeMap.get("evt_orphan_out")?.syncStatus).toBe("FAILED");
    expect(storeMap.get("evt_orphan_out")?.errorType).toBe("CONFLICT_ERROR");
  });
});
