/**
 * FinOps PDF Generator Engine
 * For Badge and Document layout rendering directly to PDF binary.
 */
import { toPng } from "html-to-image";
import { jsPDF } from "jspdf";

export interface EmployeeBadgePdfParams {
  badgeElement?: HTMLElement | null;
  employee: {
    id: string;
    name: string;
    role: string;
  };
  badge: {
    signature?: string;
    qrPayload?: string;
    expiresAt?: string;
  };
  branchName?: string;
  deptName?: string;
  fileName?: string;
}

const waitForNextPaint = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    } else {
      setTimeout(resolve, 16);
    }
  });

const sanitizeFileName = (raw: string): string => {
  const cleaned = (raw || "Collaborateur")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `Badge_${cleaned || "FINOPS"}.pdf`;
};

async function renderSvgElementToPng(
  svgEl: SVGSVGElement | null | undefined,
  sizePx = 512
): Promise<string | null> {
  if (!svgEl || typeof XMLSerializer === "undefined" || typeof document === "undefined") {
    return null;
  }

  try {
    const cloned = svgEl.cloneNode(true) as SVGSVGElement;
    if (!cloned.getAttribute("xmlns")) {
      cloned.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }
    cloned.setAttribute("width", String(sizePx));
    cloned.setAttribute("height", String(sizePx));

    const svgString = new XMLSerializer().serializeToString(cloned);
    const svgBase64 = btoa(unescape(encodeURIComponent(svgString)));
    const svgDataUrl = `data:image/svg+xml;base64,${svgBase64}`;

    return await new Promise<string | null>((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = sizePx;
          canvas.height = sizePx;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            resolve(null);
            return;
          }
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, sizePx, sizePx);
          ctx.drawImage(img, 0, 0, sizePx, sizePx);
          resolve(canvas.toDataURL("image/png"));
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = svgDataUrl;
    });
  } catch {
    return null;
  }
}

function addOfficialFooter(pdf: jsPDF, employeeId: string): void {
  const pdfWidth = pdf.internal.pageSize.getWidth();
  const pdfHeight = pdf.internal.pageSize.getHeight();
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(8);
  pdf.setTextColor(148, 163, 184);
  pdf.text(
    `Document officiel FINOPS ERP - Généré le ${new Date().toLocaleString("fr-FR")}`,
    pdfWidth / 2,
    pdfHeight - 10,
    { align: "center" }
  );
  pdf.text(`Identifiant Titulaire: ${employeeId}`, pdfWidth / 2, pdfHeight - 6, {
    align: "center",
  });
}

async function generateVectorFallbackBadgePdf(
  params: EmployeeBadgePdfParams,
  qrPngDataUrl: string | null,
  fileName: string
): Promise<void> {
  const pdf = new jsPDF({
    orientation: "portrait",
    unit: "mm",
    format: "a4",
  });

  const pdfWidth = pdf.internal.pageSize.getWidth();
  const pdfHeight = pdf.internal.pageSize.getHeight();

  // Soft page backdrop
  pdf.setFillColor(248, 250, 252);
  pdf.rect(0, 0, pdfWidth, pdfHeight, "F");

  const cardW = 112;
  const cardH = 160;
  const cardX = (pdfWidth - cardW) / 2;
  const cardY = (pdfHeight - cardH) / 2 - 4;

  // Outer frame
  pdf.setFillColor(241, 245, 249);
  pdf.roundedRect(cardX - 2.5, cardY - 2.5, cardW + 5, cardH + 5, 8, 8, "F");
  pdf.setFillColor(255, 255, 255);
  pdf.setDrawColor(226, 232, 240);
  pdf.setLineWidth(0.5);
  pdf.roundedRect(cardX, cardY, cardW, cardH, 6, 6, "FD");

  // Header
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(13);
  pdf.setTextColor(15, 23, 42);
  pdf.text("FINOPS ERP", cardX + 10, cardY + 14);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(7.5);
  pdf.setTextColor(100, 116, 139);
  pdf.text("ENTERPRISE IDENTITY BADGE", cardX + 10, cardY + 19);

  // Header divider
  pdf.setDrawColor(241, 245, 249);
  pdf.setLineWidth(0.5);
  pdf.line(cardX + 10, cardY + 24, cardX + cardW - 10, cardY + 24);

  // QR Frame
  const qrBoxSize = 62;
  const qrBoxX = (pdfWidth - qrBoxSize) / 2;
  const qrBoxY = cardY + 32;
  pdf.setDrawColor(15, 23, 42);
  pdf.setLineWidth(1.2);
  pdf.setFillColor(255, 255, 255);
  pdf.roundedRect(qrBoxX, qrBoxY, qrBoxSize, qrBoxSize, 5, 5, "FD");

  if (qrPngDataUrl) {
    pdf.addImage(qrPngDataUrl, "PNG", qrBoxX + 3, qrBoxY + 3, qrBoxSize - 6, qrBoxSize - 6);
  } else {
    pdf.setFont("courier", "bold");
    pdf.setFontSize(8);
    pdf.setTextColor(15, 23, 42);
    pdf.text("QR SIGNÉ HMAC", pdfWidth / 2, qrBoxY + qrBoxSize / 2, { align: "center" });
  }

  // Signature pill
  const sigText = `HMAC:${(params.badge.signature || "SIGNED").substring(0, 8)}`;
  const pillW = 38;
  const pillH = 7;
  const pillX = (pdfWidth - pillW) / 2;
  const pillY = qrBoxY + qrBoxSize - 3.5;
  pdf.setFillColor(15, 23, 42);
  pdf.roundedRect(pillX, pillY, pillW, pillH, 3.5, 3.5, "F");
  pdf.setFont("courier", "bold");
  pdf.setFontSize(7.5);
  pdf.setTextColor(255, 255, 255);
  pdf.text(sigText, pdfWidth / 2, pillY + 4.8, { align: "center" });

  // Holder info
  const infoStartY = qrBoxY + qrBoxSize + 15;
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(17);
  pdf.setTextColor(15, 23, 42);
  pdf.text(String(params.employee.name || "Collaborateur").toUpperCase(), pdfWidth / 2, infoStartY, {
    align: "center",
    maxWidth: cardW - 16,
  });

  pdf.setFont("courier", "bold");
  pdf.setFontSize(10);
  pdf.setTextColor(8, 145, 178);
  pdf.text(String(params.employee.role || "EMPLOYEE").toUpperCase(), pdfWidth / 2, infoStartY + 8, {
    align: "center",
  });

  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(8.5);
  pdf.setTextColor(100, 116, 139);
  const locationParts = [params.branchName, params.deptName].filter(Boolean);
  if (locationParts.length > 0) {
    pdf.text(locationParts.join(" • "), pdfWidth / 2, infoStartY + 15, {
      align: "center",
      maxWidth: cardW - 16,
    });
  }

  pdf.setFont("courier", "normal");
  pdf.setFontSize(8);
  pdf.setTextColor(148, 163, 184);
  pdf.text(`ID: ${String(params.employee.id || "").toUpperCase()}`, pdfWidth / 2, infoStartY + 22, {
    align: "center",
  });

  // Card footer
  pdf.setDrawColor(241, 245, 249);
  pdf.setLineWidth(0.5);
  pdf.line(cardX + 10, cardY + cardH - 14, cardX + cardW - 10, cardY + cardH - 14);
  pdf.setFont("courier", "bold");
  pdf.setFontSize(6.5);
  pdf.setTextColor(148, 163, 184);
  pdf.text("CERTIFICATION SÉCURITÉ NIVEAU 4 • SSOT VERIFIED", pdfWidth / 2, cardY + cardH - 7, {
    align: "center",
  });

  addOfficialFooter(pdf, params.employee.id);
  pdf.save(fileName);
}

/**
 * Exports a high-fidelity employee QR badge PDF.
 * Uses DOM-to-PNG capture with layout sync + aspect-ratio preservation,
 * and falls back automatically to pure jsPDF vector + SVG-QR canvas rendering if html-to-image fails.
 */
export async function exportEmployeeBadgePdf(params: EmployeeBadgePdfParams): Promise<void> {
  if (!params.badge?.qrPayload || !params.badge.qrPayload.trim()) {
    throw new Error("Aucun badge actif n'est disponible pour le téléchargement.");
  }

  const fileName = params.fileName || sanitizeFileName(params.employee.name);
  const element = params.badgeElement || null;

  let qrSvgElement: SVGSVGElement | null = null;
  if (element) {
    qrSvgElement =
      (element.querySelector('[data-qr-svg-host="true"] svg') as SVGSVGElement | null) ||
      (element.querySelector("svg") as SVGSVGElement | null);
  }

  if (element) {
    const prevDisplay = element.style.display;
    const prevPosition = element.style.position;
    const prevLeft = element.style.left;
    const prevTop = element.style.top;
    const prevPointerEvents = element.style.pointerEvents;
    const prevZIndex = element.style.zIndex;

    const wasHidden =
      prevDisplay === "none" ||
      (typeof window !== "undefined" && window.getComputedStyle(element).display === "none");

    try {
      if (wasHidden) {
        element.style.display = "flex";
        element.style.position = "fixed";
        element.style.left = "-9999px";
        element.style.top = "0";
        element.style.pointerEvents = "none";
        element.style.zIndex = "-1";
        await waitForNextPaint();
      }

      const measuredWidth = element.offsetWidth || 400;
      const measuredHeight = element.offsetHeight || 560;

      const dataUrl = await toPng(element, {
        quality: 1,
        pixelRatio: 2,
        backgroundColor: "#ffffff",
        skipFonts: true,
        cacheBust: true,
      });

      if (dataUrl && dataUrl.startsWith("data:image/png") && dataUrl.length > 500) {
        const pdf = new jsPDF({
          orientation: "portrait",
          unit: "mm",
          format: "a4",
        });

        const pdfWidth = pdf.internal.pageSize.getWidth();
        const pdfHeight = pdf.internal.pageSize.getHeight();
        const ratio = measuredHeight > 0 && measuredWidth > 0 ? measuredHeight / measuredWidth : 1.4;
        const badgeWidth = 104;
        const badgeHeight = Math.min(220, Math.max(95, badgeWidth * ratio));
        const x = (pdfWidth - badgeWidth) / 2;
        const y = Math.max(14, (pdfHeight - badgeHeight) / 2 - 4);

        pdf.setFillColor(248, 250, 252);
        pdf.rect(0, 0, pdfWidth, pdfHeight, "F");
        pdf.addImage(dataUrl, "PNG", x, y, badgeWidth, badgeHeight);
        addOfficialFooter(pdf, params.employee.id);
        pdf.save(fileName);
        return;
      }
    } catch (err) {
      console.warn("[generateBadgePdf] html-to-image capture failed, using vector jsPDF fallback:", err);
    } finally {
      if (wasHidden) {
        element.style.display = prevDisplay;
        element.style.position = prevPosition;
        element.style.left = prevLeft;
        element.style.top = prevTop;
        element.style.pointerEvents = prevPointerEvents;
        element.style.zIndex = prevZIndex;
      }
    }
  }

  // Tier 2: Guaranteed vector jsPDF fallback with high-res SVG QR
  const qrPng = await renderSvgElementToPng(qrSvgElement, 512);
  await generateVectorFallbackBadgePdf(params, qrPng, fileName);
}

export async function generateBadgePdf(
  badgeElement: HTMLElement,
  fileName: string = "badge.pdf"
): Promise<void> {
  if (!badgeElement) {
    throw new Error("Badge element is required for PDF generation.");
  }

  try {
    const dataUrl = await toPng(badgeElement, {
      quality: 1,
      pixelRatio: 2,
      backgroundColor: "#ffffff",
      skipFonts: true,
      cacheBust: true,
    });

    const pdf = new jsPDF({
      orientation: "portrait",
      unit: "mm",
      format: [54, 85.6],
    });

    pdf.addImage(dataUrl, "PNG", 0, 0, 54, 85.6);
    pdf.save(fileName);
  } catch (error) {
    console.error("PDF generation failed:", error);
    throw error;
  }
}

