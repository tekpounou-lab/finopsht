import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  isDeterministicFirestoreError,
  isRetriableFirestoreError,
  withFirestoreRetry,
} from "../../../services/firestore/firestoreRetry";

const mockGetDocs = vi.fn<(...args: any[]) => any>();
const mockGetDoc = vi.fn<(...args: any[]) => any>();
const mockWhere = vi.fn((...args: any[]) => ({ type: "where", args }));
const mockQuery = vi.fn((...args: any[]) => ({ type: "query", args }));
const mockCollection = vi.fn((...args: any[]) => ({ type: "collection", name: args[1] }));
const mockDoc = vi.fn((...args: any[]) => ({ type: "doc", col: args[1], id: args[2] }));
const mockLimit = vi.fn((...args: any[]) => ({ type: "limit", n: args[0] }));

vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  return {
    ...actual,
    getDocs: (...args: any[]) => mockGetDocs(...args),
    getDoc: (...args: any[]) => mockGetDoc(...args),
    where: (...args: any[]) => mockWhere(...args),
    query: (...args: any[]) => mockQuery(...args),
    collection: (...args: any[]) => mockCollection(...args),
    doc: (...args: any[]) => mockDoc(...args),
    limit: (...args: any[]) => mockLimit(...args),
  };
});

vi.mock("../../../lib/firebase", async () => {
  const retry = await import("../../../services/firestore/firestoreRetry");
  return {
    db: { __mockDb: true },
    auth: { currentUser: { uid: "uid_owner_a" } },
    OperationType: { GET: "get", WRITE: "write", DELETE: "delete", LIST: "list" },
    logFirestoreError: vi.fn(),
    handleFirestoreError: vi.fn((err: unknown) => {
      throw err;
    }),
    withFirestoreRetry: retry.withFirestoreRetry,
    isRetriableFirestoreError: retry.isRetriableFirestoreError,
    isDeterministicFirestoreError: retry.isDeterministicFirestoreError,
  };
});

import { WorkflowRepository } from "../../../modules/workflow/WorkflowRepository";
import { WorkflowEngine } from "../../../modules/workflow/WorkflowEngine";
import { SubscriptionPlanRepository } from "../../../repositories/SubscriptionPlanRepository";

describe("Production Incident — Firestore Internal Assertion b815 Remediation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    WorkflowRepository.invalidateCache();
  });

  describe("1. Deterministic vs Transient Firestore error classification", () => {
    it("classifies b815, INTERNAL ASSERTION FAILED, nullValue TypeError, and permission-denied as deterministic (NON-retriable)", () => {
      const deterministicErrors = [
        new Error("FIRESTORE (12.19.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: b815)"),
        new TypeError("Cannot use 'in' operator to search for 'nullValue' in null"),
        Object.assign(new Error("Missing or insufficient permissions."), { code: "permission-denied" }),
        Object.assign(new Error("Invalid query argument"), { code: "invalid-argument" }),
        Object.assign(new Error("Index required"), { code: "failed-precondition" }),
      ];

      for (const err of deterministicErrors) {
        expect(isDeterministicFirestoreError(err)).toBe(true);
        expect(isRetriableFirestoreError(err)).toBe(false);
      }
    });

    it("classifies genuine transient network/overload errors as retriable", () => {
      const transientErrors = [
        Object.assign(new Error("The service is currently unavailable."), { code: "unavailable" }),
        Object.assign(new Error("Deadline exceeded"), { code: "deadline-exceeded" }),
        new Error("Overload, please retry with backoff."),
        new Error("Failed to get document because the client is offline."),
      ];

      for (const err of transientErrors) {
        expect(isDeterministicFirestoreError(err)).toBe(false);
        expect(isRetriableFirestoreError(err)).toBe(true);
      }
    });

    it("does NOT retry b815 or nullValue TypeError in withFirestoreRetry (executes exactly once)", async () => {
      const b815Op = vi.fn().mockRejectedValue(
        new Error("FIRESTORE (12.19.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: b815)")
      );
      await expect(
        withFirestoreRetry(b815Op, { maxRetries: 4, baseDelayMs: 1, maxDelayMs: 5, tag: "test-b815" })
      ).rejects.toThrow(/ID: b815/);
      expect(b815Op).toHaveBeenCalledTimes(1);

      const nullValOp = vi.fn().mockRejectedValue(
        new TypeError("Cannot use 'in' operator to search for 'nullValue' in null")
      );
      await expect(
        withFirestoreRetry(nullValOp, { maxRetries: 4, baseDelayMs: 1, maxDelayMs: 5, tag: "test-null" })
      ).rejects.toThrow(/nullValue/);
      expect(nullValOp).toHaveBeenCalledTimes(1);
    });

    it("retries genuinely transient errors and succeeds when Firestore recovers", async () => {
      const transientOp = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("Service unavailable"), { code: "unavailable" }))
        .mockResolvedValueOnce("recovered");

      const result = await withFirestoreRetry(transientOp, {
        maxRetries: 3,
        baseDelayMs: 1,
        maxDelayMs: 5,
        tag: "test-transient",
      });

      expect(result).toBe("recovered");
      expect(transientOp).toHaveBeenCalledTimes(2);
    });
  });

  describe("2. WorkflowRepository.findActiveByEntity & dynamic query validation", () => {
    it("executes tenant-scoped query with valid parameters and returns matching instances", async () => {
      mockGetDocs.mockResolvedValueOnce({
        docs: [
          { data: () => ({ id: "wfi_1", businessId: "biz_a", entityId: "emp_1", status: "RUNNING" }) },
        ],
      });

      const res = await WorkflowRepository.findActiveByEntity(" emp_1 ", " biz_a ");
      expect(res).toHaveLength(1);
      expect(res[0].businessId).toBe("biz_a");
      expect(mockWhere).toHaveBeenCalledWith("businessId", "==", "biz_a");
      expect(mockWhere).toHaveBeenCalledWith("entityId", "==", "emp_1");
      expect(mockWhere).toHaveBeenCalledWith("status", "in", ["PENDING", "RUNNING", "WAITING_APPROVAL"]);
    });

    it("returns empty array cleanly when no workflow instances exist", async () => {
      mockGetDocs.mockResolvedValueOnce({ docs: [] });
      const res = await WorkflowRepository.findActiveByEntity("emp_none", "biz_a");
      expect(res).toEqual([]);
    });

    it("rejects missing, null, undefined, or non-string parameters BEFORE touching Firestore API", async () => {
      const invalidCases: Array<[any, any]> = [
        ["", "biz_a"],
        ["   ", "biz_a"],
        ["emp_1", ""],
        [null, "biz_a"],
        ["emp_1", null],
        [undefined, "biz_a"],
        ["emp_1", undefined],
        [{ id: "emp_1" }, "biz_a"],
        ["emp_1", 12345],
      ];

      for (const [entityId, businessId] of invalidCases) {
        await expect(WorkflowRepository.findActiveByEntity(entityId, businessId)).rejects.toThrow(TypeError);
      }
      expect(mockWhere).not.toHaveBeenCalled();
      expect(mockGetDocs).not.toHaveBeenCalled();
    });

    it("rejects incomplete/invalid dynamic filterStatus in listInstances without calling Firestore", async () => {
      await expect(WorkflowRepository.listInstances("biz_a", "   ")).rejects.toThrow(TypeError);
      await expect(WorkflowRepository.listInstances("biz_a", { status: "RUNNING" } as any)).rejects.toThrow(TypeError);
      expect(mockGetDocs).not.toHaveBeenCalled();
    });

    it("propagates permission-denied and b815 errors instead of silently masking as []", async () => {
      mockGetDocs.mockRejectedValueOnce(
        Object.assign(new Error("Missing or insufficient permissions."), { code: "permission-denied" })
      );
      await expect(WorkflowRepository.findActiveByEntity("emp_1", "biz_b")).rejects.toThrow(/permissions/i);
      expect(mockGetDocs).toHaveBeenCalledTimes(1);

      mockGetDocs.mockRejectedValueOnce(
        new Error("FIRESTORE (12.19.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: b815)")
      );
      await expect(WorkflowRepository.findActiveByEntity("emp_1", "biz_a")).rejects.toThrow(/b815/);
      expect(mockGetDocs).toHaveBeenCalledTimes(2);
    });
  });

  describe("3. WorkflowEngine EventBus guard (prevents spurious settings queries)", () => {
    it("does NOT query workflow_instances for non-workflow events (e.g. SettingsUpdated, SecurityAuditLogged)", async () => {
      await (WorkflowEngine as any).updateActiveWorkflows({
        type: "SettingsUpdated",
        businessId: "biz_a",
        payload: { id: "settings_1" },
      });
      await (WorkflowEngine as any).updateActiveWorkflows({
        type: "SecurityAuditLogged",
        businessId: "biz_a",
        payload: { id: { nested: true } },
      });
      expect(mockGetDocs).not.toHaveBeenCalled();
    });

    it("skips invalid/null/undefined entityId or businessId even on workflow transition events", async () => {
      await (WorkflowEngine as any).updateActiveWorkflows({
        type: "LeaveApproved",
        businessId: "biz_a",
        payload: { id: null },
      });
      await (WorkflowEngine as any).updateActiveWorkflows({
        type: "InvitationAccepted",
        businessId: undefined,
        payload: { employeeId: "emp_1" },
      });
      expect(mockGetDocs).not.toHaveBeenCalled();
    });
  });

  describe("4. SubscriptionPlanRepository independent validation & b815 non-masking", () => {
    it("rejects null, undefined, empty, or non-string planId in getPlanById before calling doc()", async () => {
      await expect(SubscriptionPlanRepository.getPlanById("" as any)).rejects.toThrow(TypeError);
      await expect(SubscriptionPlanRepository.getPlanById(null as any)).rejects.toThrow(TypeError);
      await expect(SubscriptionPlanRepository.getPlanById(undefined as any)).rejects.toThrow(TypeError);
      await expect(SubscriptionPlanRepository.getPlanById({ id: "STARTER" } as any)).rejects.toThrow(TypeError);
      expect(mockDoc).not.toHaveBeenCalled();
    });

    it("propagates deterministic b815 error in getAllPlans instead of silently masking it", async () => {
      mockGetDocs.mockRejectedValueOnce(
        new Error("FIRESTORE (12.19.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: b815)")
      );
      await expect(SubscriptionPlanRepository.getAllPlans()).rejects.toThrow(/b815/);
    });

    it("returns default plans cleanly when subscription_plans collection is empty", async () => {
      mockGetDocs.mockResolvedValueOnce({ empty: true, forEach: () => {} });
      const plans = await SubscriptionPlanRepository.getAllPlans();
      expect(plans.length).toBeGreaterThan(0);
    });
  });
});
