import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const {
  mockToPng,
  mockPdfSave,
  mockPdfOutput,
  mockPdfAddImage,
  mockPdfRect,
  mockPdfRoundedRect,
  mockPdfText,
  mockPdfLine,
} = vi.hoisted(() => ({
  mockToPng: vi.fn(),
  mockPdfSave: vi.fn(),
  mockPdfOutput: vi.fn(() => new Blob(["%PDF-1.4-mock"], { type: "application/pdf" })),
  mockPdfAddImage: vi.fn(),
  mockPdfRect: vi.fn(),
  mockPdfRoundedRect: vi.fn(),
  mockPdfText: vi.fn(),
  mockPdfLine: vi.fn(),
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
    output = mockPdfOutput;
  }
  return {
    jsPDF: MockJsPDF,
    default: MockJsPDF,
  };
});

vi.mock("../../../lib/firebase", () => ({
  db: { __mock: true },
  auth: { currentUser: null },
}));

vi.mock("../../../modules/identity/IdentityContext", () => ({
  useIdentity: () => ({
    user: { uid: "uid_emp_1", email: "emp@finops.test" },
    role: "EMPLOYEE",
    business: { id: "biz_1", name: "FINOPS Test" },
    employeeId: "emp_1",
  }),
}));

import {
  isMobileBrowser,
  verifyCanvasHasQrContrast,
  renderSvgElementToVerifiedQrPng,
  deliverBlobDownload,
  exportEmployeeBadgePdf,
  exportEmployeeBadgePng,
} from "../../../lib/generateBadgePdf";
import { EnterpriseErrorBoundary } from "../../../components/ui/ErrorBoundary";
import { MyPayrollSection } from "../../../pages/employee/components/MyPayrollSection";
import { MyEmploymentSection } from "../../../pages/employee/components/MyEmploymentSection";
import { MyActivitySection } from "../../../pages/employee/components/MyActivitySection";
import { MyDocumentsSection } from "../../../pages/employee/components/MyDocumentsSection";
import { MyBadgeSection } from "../../../pages/employee/components/MyBadgeSection";
import { MyWorkspace } from "../../../pages/employee/MyWorkspace";
import { AnalyticsEngine } from "../../../domains/analytics/services/AnalyticsEngine";

function createFakeCanvasContext(pixelMode: "white" | "transparent" | "qr") {
  const fillCalls: any[] = [];
  const ctx: any = {
    fillStyle: "#ffffff",
    strokeStyle: "#000000",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    fillRect: vi.fn((...args: any[]) => fillCalls.push({ op: "fillRect", style: ctx.fillStyle, args })),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    fill: vi.fn((...args: any[]) => fillCalls.push({ op: "fill", style: ctx.fillStyle, args })),
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        const idx = i * 4;
        if (pixelMode === "transparent") {
          data[idx] = 0;
          data[idx + 1] = 0;
          data[idx + 2] = 0;
          data[idx + 3] = 0;
        } else if (pixelMode === "white") {
          data[idx] = 255;
          data[idx + 1] = 255;
          data[idx + 2] = 255;
          data[idx + 3] = 255;
        } else {
          // ~42% dark QR modules on ~58% opaque white background (prime modulus 7 avoids stride aliasing)
          const isDark = i % 7 < 3;
          data[idx] = isDark ? 0 : 255;
          data[idx + 1] = isDark ? 0 : 255;
          data[idx + 2] = isDark ? 0 : 255;
          data[idx + 3] = 255;
        }
      }
      return { data, width: w, height: h };
    }),
    _fillCalls: fillCalls,
  };
  return ctx;
}

function createFakeQrSvg(hasDarkPath = true): any {
  const pathEl = {
    getAttribute: (attr: string) => {
      if (attr === "d") return "M0 0h5v5H0zM10 10h5v5h-5z";
      if (attr === "fill") return hasDarkPath ? "#000000" : "#ffffff";
      return null;
    },
  };
  return {
    getAttribute: (attr: string) => {
      if (attr === "viewBox") return "0 0 33 33";
      if (attr === "width") return "185";
      if (attr === "height") return "185";
      return null;
    },
    setAttribute: vi.fn(),
    cloneNode: () => createFakeQrSvg(hasDarkPath),
    querySelectorAll: (sel: string) => {
      if (sel === "path") return [pathEl];
      return [];
    },
  };
}

describe("Gate 15D — Incident A: Employee Workspace Runtime Resilience & Isolation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders MyWorkspace cleanly for a valid EMPLOYEE with empty optional data", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(MyWorkspace, {
          employee: {
            id: "emp_1",
            name: "Marie Pierre",
            email: "emp@finops.test",
            role: "EMPLOYEE",
            position: "Caissière",
            departmentId: "dept_1",
            branchId: "branch_1",
            hireDate: "2025-01-15",
            status: "ACTIVE",
            isActive: true,
            baseSalary: 35000,
            paymentModel: "FIXED",
            business_id: "biz_1",
            createdAt: "2025-01-15T00:00:00.000Z",
            updatedAt: "2025-01-15T00:00:00.000Z",
          },
          employees: [],
          transactions: [],
          attendanceRecords: [],
          payrollRecords: [],
          leaves: [],
          shifts: [],
        })
      )
    );

    expect(html).toContain("Marie Pierre");
    expect(html).not.toContain("Anomalie d&#x27;affichage de la section");
    expect(html).toContain("employee-workspace-nav");
  });

  it("catches AnalyticsEngine.generateSnapshot() runtime crash without crashing MyWorkspace", () => {
    const spyErr = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(AnalyticsEngine, "generateSnapshot").mockImplementation(() => {
      throw new Error("Simulated malformed analytics payload");
    });

    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(MyWorkspace, {
          employee: {
            id: "emp_1",
            name: "Marie Pierre",
            email: "emp@finops.test",
            role: "EMPLOYEE",
            position: "Caissière",
            departmentId: "dept_1",
            branchId: "branch_1",
            hireDate: "2025-01-15",
            status: "ACTIVE",
            isActive: true,
            baseSalary: 35000,
            paymentModel: "FIXED",
            business_id: "biz_1",
            createdAt: "2025-01-15T00:00:00.000Z",
            updatedAt: "2025-01-15T00:00:00.000Z",
          },
        })
      )
    );

    expect(html).toContain("workspace-context-error-banner");
    expect(html).toContain("indicateurs de performance");
    expect(html).toContain("employee-workspace-nav");
    expect(spyErr).toHaveBeenCalled();
  });

  it("shows fail-closed banner when operational employee record is missing", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(MyWorkspace, {
          employees: [],
        })
      )
    );

    expect(html).toContain("workspace-unlinked-employee-banner");
    expect(html).not.toContain("Anomalie d&#x27;affichage de la section");
  });

  it("isolates a single-section crash inside EnterpriseErrorBoundary without affecting sibling navigation", () => {
    const boundary = new EnterpriseErrorBoundary({
      sectionName: "EMPLOYEE_WORKSPACE_SALES",
      children: React.createElement("div", null, "OK"),
    });
    const derived = EnterpriseErrorBoundary.getDerivedStateFromError(new Error("Section crash"));
    expect(derived.hasError).toBe(true);
    expect(derived.error?.message).toBe("Section crash");

    (boundary as any).state = derived;
    const fallbackEl = boundary.render();
    const fallbackHtml = renderToStaticMarkup(fallbackEl as React.ReactElement);
    expect(fallbackHtml).toContain("Anomalie d&#x27;affichage de la section");
    expect(fallbackHtml).toContain("btn-retry-section-error");
    expect(fallbackHtml).toContain("Réessayer");
  });

  it("renders child sections safely without BusinessProvider or when optional fields are undefined", () => {
    const partialEmp: any = {
      id: undefined,
      name: "Employé Partiel",
      role: "EMPLOYEE",
      status: "ACTIVE",
      business_id: "biz_1",
    };

    // MyPayrollSection must NOT throw without BusinessProvider
    expect(() =>
      renderToStaticMarkup(
        React.createElement(MyPayrollSection, {
          employee: partialEmp,
          payrollRecords: [],
          deptName: "Opérations",
          branchName: "Port-au-Prince",
          tw: {},
        })
      )
    ).not.toThrow();

    // MyEmploymentSection must NOT crash when contract.status is undefined
    expect(() =>
      renderToStaticMarkup(
        React.createElement(MyEmploymentSection, {
          employee: partialEmp,
          employeeContracts: [
            {
              id: "ctr_1",
              employeeId: undefined as any,
              contractType: "CDI",
              payRegime: "MONTHLY",
              salaryBaseHtg: 25000,
              generatedAt: "",
              status: undefined as any,
            } as any,
          ],
          deptName: "Opérations",
          branchName: "Port-au-Prince",
          tw: {},
        })
      )
    ).not.toThrow();

    // MyActivitySection must NOT crash when forensic log fields are undefined
    expect(() =>
      renderToStaticMarkup(
        React.createElement(MyActivitySection, {
          employee: partialEmp,
          forensicLogs: [{ id: "log_1", actorId: undefined, action: undefined } as any],
          tw: {},
        })
      )
    ).not.toThrow();

    // MyDocumentsSection must NOT crash when optional fields are missing
    expect(() =>
      renderToStaticMarkup(
        React.createElement(MyDocumentsSection, {
          employee: partialEmp,
          employeeContracts: [],
          payrollRecords: [],
          deptName: "Opérations",
          branchName: "Port-au-Prince",
          tw: {},
        })
      )
    ).not.toThrow();

    // MyBadgeSection must NOT crash when employee.id is undefined
    expect(() =>
      renderToStaticMarkup(
        React.createElement(MyBadgeSection, {
          employee: partialEmp,
          deptName: "Opérations",
          branchName: "Port-au-Prince",
          tw: {},
        })
      )
    ).not.toThrow();
  });

  it("does not log employee email PII in MyWorkspace console.debug", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/pages/employee/MyWorkspace.tsx"),
      "utf8"
    );
    expect(src).not.toContain("email: ${resolvedEmployee.email}");
    expect(src).toContain("EnterpriseErrorBoundary");
  });
});

describe("Gate 15D — Incident B: Mobile QR Badge Export & Non-Blank Verification", () => {
  const originalDocument = globalThis.document;
  const originalNavigator = globalThis.navigator;
  const originalURL = globalThis.URL;
  const originalPath2D = (globalThis as any).Path2D;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true });
    Object.defineProperty(globalThis, "navigator", { value: originalNavigator, configurable: true });
    Object.defineProperty(globalThis, "URL", { value: originalURL, configurable: true });
    (globalThis as any).Path2D = originalPath2D;
  });

  it("detects mobile browsers accurately (iOS Safari, iPadOS desktop UA, Android Chrome vs Desktop)", () => {
    expect(
      isMobileBrowser(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
        5,
        390
      )
    ).toBe(true);
    expect(
      isMobileBrowser(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
        5,
        412
      )
    ).toBe(true);
    expect(
      isMobileBrowser(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
        5,
        1024
      )
    ).toBe(true);
    expect(
      isMobileBrowser(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
        0,
        1440
      )
    ).toBe(false);
  });

  it("rejects solid white and transparent canvases, and accepts high-contrast QR canvases", () => {
    const whiteCtx = createFakeCanvasContext("white");
    const transparentCtx = createFakeCanvasContext("transparent");
    const qrCtx = createFakeCanvasContext("qr");

    const whiteRes = verifyCanvasHasQrContrast(whiteCtx, 128, 128);
    expect(whiteRes.valid).toBe(false);
    expect(whiteRes.darkRatio).toBe(0);

    const transparentRes = verifyCanvasHasQrContrast(transparentCtx, 128, 128);
    expect(transparentRes.valid).toBe(false);

    const qrRes = verifyCanvasHasQrContrast(qrCtx, 128, 128);
    expect(qrRes.valid).toBe(true);
    expect(qrRes.darkRatio).toBeGreaterThan(0.2);
    expect(qrRes.lightRatio).toBeGreaterThan(0.5);
  });

  it("rasterizes QR SVG via direct Canvas 2D Path2D and rejects blank white rasterization with explicit error", async () => {
    (globalThis as any).Path2D = class MockPath2D {
      d: string;
      constructor(d: string) {
        this.d = d;
      }
    };

    const qrCtx = createFakeCanvasContext("qr");
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => qrCtx,
      toDataURL: () => "data:image/png;base64,VERIFIED_QR_PNG_DATA",
    };

    Object.defineProperty(globalThis, "document", {
      value: {
        createElement: (tag: string) => (tag === "canvas" ? fakeCanvas : {}),
      },
      configurable: true,
    });

    const verifiedPng = await renderSvgElementToVerifiedQrPng(createFakeQrSvg(true), 512);
    expect(verifiedPng).toBe("data:image/png;base64,VERIFIED_QR_PNG_DATA");
    expect(qrCtx.fillRect).toHaveBeenCalledWith(0, 0, 512, 512);
    expect(qrCtx.fill).toHaveBeenCalled();

    // Now simulate a blank white canvas: must THROW explicitly instead of returning a blank image
    const whiteCtx = createFakeCanvasContext("white");
    Object.defineProperty(globalThis, "document", {
      value: {
        createElement: (tag: string) =>
          tag === "canvas"
            ? { width: 0, height: 0, getContext: () => whiteCtx, toDataURL: () => "data:image/png;base64,WHITE" }
            : {},
      },
      configurable: true,
    });

    await expect(renderSvgElementToVerifiedQrPng(createFakeQrSvg(true), 512)).rejects.toThrow(
      /vide ou blanche/i
    );
  });

  it("delays URL.revokeObjectURL during mobile Blob download instead of revoking synchronously", () => {
    vi.useFakeTimers();

    const clickedAnchors: any[] = [];
    const mockCreateObjectURL = vi.fn(() => "blob:https://finopsht.vercel.app/badge-123");
    const mockRevokeObjectURL = vi.fn();

    Object.defineProperty(globalThis, "URL", {
      value: {
        createObjectURL: mockCreateObjectURL,
        revokeObjectURL: mockRevokeObjectURL,
      },
      configurable: true,
    });

    Object.defineProperty(globalThis, "document", {
      value: {
        createElement: () => ({
          href: "",
          download: "",
          rel: "",
          style: {},
          click: function (this: any) {
            clickedAnchors.push({ href: this.href, download: this.download, rel: this.rel });
          },
        }),
        body: {
          appendChild: vi.fn(),
          removeChild: vi.fn(),
        },
      },
      configurable: true,
    });

    deliverBlobDownload(new Blob(["test-png"], { type: "image/png" }), "Badge_Test.png", 60_000);

    expect(mockCreateObjectURL).toHaveBeenCalledTimes(1);
    expect(clickedAnchors).toHaveLength(1);
    expect(clickedAnchors[0].download).toBe("Badge_Test.png");
    expect(clickedAnchors[0].rel).toBe("noopener");
    // Must NOT be revoked synchronously
    expect(mockRevokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(59_999);
    expect(mockRevokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mockRevokeObjectURL).toHaveBeenCalledWith("blob:https://finopsht.vercel.app/badge-123");
  });

  it("bypasses html-to-image on mobile browsers and generates deterministic verified QR PDF with Blob download", async () => {
    (globalThis as any).Path2D = class MockPath2D {
      d: string;
      constructor(d: string) {
        this.d = d;
      }
    };

    const qrCtx = createFakeCanvasContext("qr");
    const mockCreateObjectURL = vi.fn(() => "blob:https://finopsht.vercel.app/mobile-pdf");
    const mockRevokeObjectURL = vi.fn();
    const anchorClick = vi.fn();

    Object.defineProperty(globalThis, "navigator", {
      value: {
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
        maxTouchPoints: 5,
      },
      configurable: true,
    });

    Object.defineProperty(globalThis, "URL", {
      value: {
        createObjectURL: mockCreateObjectURL,
        revokeObjectURL: mockRevokeObjectURL,
      },
      configurable: true,
    });

    Object.defineProperty(globalThis, "document", {
      value: {
        createElement: (tag: string) => {
          if (tag === "canvas") {
            return {
              width: 0,
              height: 0,
              getContext: () => qrCtx,
              toDataURL: () => "data:image/png;base64,MOBILE_QR_PNG",
            };
          }
          return {
            href: "",
            download: "",
            rel: "",
            style: {},
            click: anchorClick,
          };
        },
        body: {
          appendChild: vi.fn(),
          removeChild: vi.fn(),
        },
      },
      configurable: true,
    });

    const fakeQrSvg = createFakeQrSvg(true);
    const fakeBadgeEl: any = {
      style: { display: "none" },
      querySelector: () => fakeQrSvg,
    };

    await exportEmployeeBadgePdf({
      badgeElement: fakeBadgeEl,
      employee: { id: "emp_mobile", name: "Jean Mobile", role: "EMPLOYEE" },
      badge: { qrPayload: "FINOPS:v2:biz_1:emp_mobile:sig", signature: "a1b2c3d4e5f6" },
      branchName: "Port-au-Prince",
      deptName: "Opérations",
    });

    // Critical: html-to-image MUST be bypassed on mobile to prevent blank white <foreignObject> PDFs
    expect(mockToPng).not.toHaveBeenCalled();
    expect(mockPdfAddImage).toHaveBeenCalledWith(
      "data:image/png;base64,MOBILE_QR_PNG",
      "PNG",
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number)
    );
    expect(mockPdfText).toHaveBeenCalledWith(
      "HMAC:a1b2c3d4",
      expect.any(Number),
      expect.any(Number),
      expect.any(Object)
    );
    expect(mockPdfOutput).toHaveBeenCalledWith("blob");
    expect(mockCreateObjectURL).toHaveBeenCalledTimes(1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
    expect(mockRevokeObjectURL).not.toHaveBeenCalled();
  });

  it("exports a verified high-DPI PNG badge via Canvas 2D with non-blank contrast check", async () => {
    (globalThis as any).Path2D = class MockPath2D {
      d: string;
      constructor(d: string) {
        this.d = d;
      }
    };

    const qrCtx = createFakeCanvasContext("qr");
    const mockCreateObjectURL = vi.fn(() => "blob:https://finopsht.vercel.app/badge-png");
    const anchorClick = vi.fn();

    Object.defineProperty(globalThis, "URL", {
      value: {
        createObjectURL: mockCreateObjectURL,
        revokeObjectURL: vi.fn(),
      },
      configurable: true,
    });

    Object.defineProperty(globalThis, "document", {
      value: {
        createElement: (tag: string) => {
          if (tag === "canvas") {
            return {
              width: 0,
              height: 0,
              getContext: () => qrCtx,
              toDataURL: () => "data:image/png;base64,iVBORw0KGgo=",
              toBlob: (cb: (b: Blob) => void) => cb(new Blob(["png-bytes"], { type: "image/png" })),
            };
          }
          return {
            href: "",
            download: "",
            rel: "",
            style: {},
            click: anchorClick,
          };
        },
        body: {
          appendChild: vi.fn(),
          removeChild: vi.fn(),
        },
      },
      configurable: true,
    });

    const dataUrl = await exportEmployeeBadgePng({
      qrElement: createFakeQrSvg(true),
      employee: { id: "emp_png", name: "Claire Louis", role: "SENIOR_TELLER" },
      badge: { qrPayload: "FINOPS:v2:biz_1:emp_png:sig", signature: "deadbeef1234" },
      branchName: "Pétion-Ville",
      deptName: "Caisse",
    });

    expect(dataUrl.startsWith("data:image/png")).toBe(true);
    expect(mockCreateObjectURL).toHaveBeenCalledTimes(1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
  });
});
