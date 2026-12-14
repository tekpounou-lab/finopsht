import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockGetDoc,
  mockGetDocs,
  mockSetDoc,
  mockRunTransaction,
  mockDoc,
  mockCollection,
  mockQuery,
  mockWhere,
  mockToPng,
  mockPdfSave,
  mockPdfAddImage,
  mockPdfRect,
  mockPdfRoundedRect,
  mockPdfText,
  mockPdfLine,
} = vi.hoisted(() => ({
  mockGetDoc: vi.fn(),
  mockGetDocs: vi.fn(),
  mockSetDoc: vi.fn(),
  mockRunTransaction: vi.fn(),
  mockDoc: vi.fn((_db: any, col: string, id: string) => ({ col, id, path: `${col}/${id}` })),
  mockCollection: vi.fn((_db: any, col: string) => ({ col })),
  mockQuery: vi.fn((colRef: any, ...constraints: any[]) => ({ col: colRef.col, constraints })),
  mockWhere: vi.fn((field: string, op: string, value: any) => ({ field, op, value })),
  mockToPng: vi.fn(),
  mockPdfSave: vi.fn(),
  mockPdfAddImage: vi.fn(),
  mockPdfRect: vi.fn(),
  mockPdfRoundedRect: vi.fn(),
  mockPdfText: vi.fn(),
  mockPdfLine: vi.fn(),
}));

vi.mock("../../../lib/firebase", () => ({
  db: { __mock: true },
  auth: { currentUser: null },
}));

vi.mock("firebase/firestore", () => ({
  doc: mockDoc,
  collection: mockCollection,
  query: mockQuery,
  where: mockWhere,
  getDoc: mockGetDoc,
  getDocs: mockGetDocs,
  setDoc: mockSetDoc,
  runTransaction: mockRunTransaction,
  serverTimestamp: vi.fn(() => "SERVER_TS"),
}));

vi.mock("../../../services/audit/EmployeeAuditService", () => ({
  EmployeeAuditService: {
    logTransition: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("../../../modules/runtime/EventBus", () => ({
  EventBus: {
    createEvent: vi.fn((e: any) => e),
    publish: vi.fn(),
  },
}));

vi.mock("html-to-image", () => ({
  toPng: mockToPng,
}));

vi.mock("jspdf", () => {
  class MockJsPDF {
    internal = {
      pageSize: {
        getWidth: () => 210,
        getHeight: () => 297,
      },
    };
    setFillColor = vi.fn();
    setDrawColor = vi.fn();
    setLineWidth = vi.fn();
    setFont = vi.fn();
    setFontSize = vi.fn();
    setTextColor = vi.fn();
    rect = mockPdfRect;
    roundedRect = mockPdfRoundedRect;
    line = mockPdfLine;
    text = mockPdfText;
    addImage = mockPdfAddImage;
    save = mockPdfSave;
  }
  return {
    jsPDF: MockJsPDF,
    default: MockJsPDF,
  };
});

import { LeaveRepository } from "../../../repositories/LeaveRepository";
import { exportEmployeeBadgePdf } from "../../../lib/generateBadgePdf";
import { PayrollLockService } from "../../../services/payroll/PayrollLockService";

describe("LeaveRepository.createLeaveRequest (self-service & RBAC resilience)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    PayrollLockService.invalidateAll();
  });

  it("succeeds for a non-admin EMPLOYEE even when leave_balances and leave_approvals reject writes with permission-denied", async () => {
    const writtenDocs: Record<string, any> = {};

    mockGetDoc.mockImplementation(async (ref: any) => {
      if (ref.col === "employees") {
        return {
          exists: () => true,
          data: () => ({ id: "emp_1", status: "ACTIVE", isActive: true, business_id: "biz_1" }),
        };
      }
      if (ref.col === "leave_balances") {
        return { exists: () => false, data: () => null };
      }
      return { exists: () => false, data: () => null };
    });

    mockGetDocs.mockImplementation(async () => ({
      empty: true,
      docs: [],
    }));

    mockSetDoc.mockImplementation(async (ref: any) => {
      const err: any = new Error("Missing or insufficient permissions.");
      err.code = "permission-denied";
      if (ref.col === "leave_balances" || ref.col === "leave_approvals") {
        throw err;
      }
    });

    mockRunTransaction.mockImplementation(async (_db: any, cb: any) => {
      const tx = {
        set: (ref: any, data: any) => {
          writtenDocs[ref.path] = data;
        },
      };
      return await cb(tx);
    });

    const created = await LeaveRepository.createLeaveRequest(
      {
        business_id: "biz_1",
        employeeId: "emp_1",
        employeeName: "Jean Baptiste",
        type: "ANNUAL_LEAVE",
        startDate: "2026-07-10",
        endDate: "2026-07-12",
        reason: "Repos familial",
        status: "SUBMITTED",
      },
      { id: "emp_1", name: "Jean Baptiste", role: "EMPLOYEE" }
    );

    expect(created.id).toBeTruthy();
    expect(created.status).toBe("SUBMITTED");
    expect(created.totalDays).toBe(3);
    expect(writtenDocs[`leave_requests/${created.id}`]).toBeDefined();
    expect(writtenDocs[`leaves/${created.id}`]).toBeDefined();
    expect(writtenDocs[`leaves/${created.id}`].business_id).toBe("biz_1");
  });

  it("still blocks leave requests overlapping a LOCKED payroll cycle", async () => {
    mockGetDoc.mockResolvedValue({
      exists: () => true,
      data: () => ({ id: "emp_1", status: "ACTIVE", isActive: true }),
    });

    mockGetDocs.mockImplementation(async (q: any) => {
      if (q.col === "payroll_cycles") {
        return {
          empty: false,
          docs: [
            {
              data: () => ({
                business_id: "biz_1",
                status: "LOCKED",
                startDate: "2026-07-01",
                endDate: "2026-07-31",
              }),
            },
          ],
        };
      }
      return { empty: true, docs: [] };
    });

    await expect(
      LeaveRepository.createLeaveRequest(
        {
          business_id: "biz_1",
          employeeId: "emp_1",
          employeeName: "Jean Baptiste",
          type: "ANNUAL_LEAVE",
          startDate: "2026-07-10",
          endDate: "2026-07-12",
          reason: "Test période clôturée",
          status: "SUBMITTED",
        },
        { id: "emp_1", name: "Jean Baptiste", role: "EMPLOYEE" }
      )
    ).rejects.toThrow(/Période verrouillée/i);
  });

  it("still blocks leave requests when existing approved leaves exhaust the yearly balance", async () => {
    mockGetDoc.mockImplementation(async (ref: any) => {
      if (ref.col === "employees") {
        return { exists: () => true, data: () => ({ id: "emp_1", status: "ACTIVE", isActive: true }) };
      }
      return { exists: () => false, data: () => null };
    });

    mockGetDocs.mockImplementation(async (q: any) => {
      if (q.col === "leave_requests") {
        return {
          empty: false,
          docs: [
            {
              id: "lv_prev",
              data: () => ({
                business_id: "biz_1",
                employeeId: "emp_1",
                type: "SPECIAL_LEAVE",
                startDate: "2026-02-01",
                endDate: "2026-02-04",
                totalDays: 4,
                status: "APPROVED",
              }),
            },
          ],
        };
      }
      return { empty: true, docs: [] };
    });

    mockSetDoc.mockRejectedValue(Object.assign(new Error("permission-denied"), { code: "permission-denied" }));

    await expect(
      LeaveRepository.createLeaveRequest(
        {
          business_id: "biz_1",
          employeeId: "emp_1",
          employeeName: "Jean Baptiste",
          type: "SPECIAL_LEAVE",
          startDate: "2026-08-10",
          endDate: "2026-08-12",
          reason: "Événement familial",
          status: "SUBMITTED",
        },
        { id: "emp_1", name: "Jean Baptiste", role: "EMPLOYEE" }
      )
    ).rejects.toThrow(/Solde de congé insuffisant/i);
  });
});

describe("exportEmployeeBadgePdf (DOM capture + vector fallback)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects cleanly when no active badge qrPayload is provided", async () => {
    await expect(
      exportEmployeeBadgePdf({
        employee: { id: "emp_1", name: "Marie Pierre", role: "TELLER" },
        badge: { qrPayload: "" },
      })
    ).rejects.toThrow(/Aucun badge actif/i);
  });

  it("exports PDF via html-to-image when capture succeeds", async () => {
    const fakePng = `data:image/png;base64,${"A".repeat(600)}`;
    mockToPng.mockResolvedValue(fakePng);

    const fakeEl: any = {
      style: {
        display: "none",
        position: "relative",
        left: "auto",
        top: "auto",
        pointerEvents: "auto",
        zIndex: "auto",
      },
      offsetWidth: 400,
      offsetHeight: 600,
      querySelector: () => null,
    };

    await exportEmployeeBadgePdf({
      badgeElement: fakeEl,
      employee: { id: "emp_1", name: "Marie Pierre", role: "TELLER" },
      badge: { qrPayload: "FINOPS:emp_1:sig", signature: "abcdef123456" },
      branchName: "Port-au-Prince",
      deptName: "Caisse",
    });

    expect(mockToPng).toHaveBeenCalledTimes(1);
    expect(mockPdfAddImage).toHaveBeenCalledWith(fakePng, "PNG", expect.any(Number), expect.any(Number), 104, 156);
    expect(mockPdfSave).toHaveBeenCalledWith("Badge_Marie_Pierre.pdf");
    // Original display restored
    expect(fakeEl.style.display).toBe("none");
  });

  it("falls back automatically to pure jsPDF vector badge when html-to-image throws", async () => {
    mockToPng.mockRejectedValue(new Error("SecurityError: CSS rules inaccessible"));

    const fakeEl: any = {
      style: {
        display: "flex",
        position: "relative",
        left: "0",
        top: "0",
        pointerEvents: "auto",
        zIndex: "0",
      },
      offsetWidth: 400,
      offsetHeight: 560,
      querySelector: () => null,
    };

    await exportEmployeeBadgePdf({
      badgeElement: fakeEl,
      employee: { id: "emp_2", name: "Jean Édouard", role: "OWNER" },
      badge: { qrPayload: "FINOPS:emp_2:sig", signature: "98765432abcd" },
      branchName: "Siège Social",
      deptName: "Direction",
    });

    expect(mockToPng).toHaveBeenCalledTimes(1);
    expect(mockPdfRoundedRect).toHaveBeenCalled();
    expect(mockPdfText).toHaveBeenCalledWith(
      "JEAN ÉDOUARD",
      expect.any(Number),
      expect.any(Number),
      expect.any(Object)
    );
    expect(mockPdfSave).toHaveBeenCalledWith("Badge_Jean_Edouard.pdf");
  });
});
