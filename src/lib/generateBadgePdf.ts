/**
 * FinOps PDF & PNG Badge Generator Engine
 * Deterministic, mobile-safe badge export with pixel-contrast verification
 * to prevent blank white downloads on iOS Safari and Android Chrome.
 */
import { toPng } from "html-to-image";
import { jsPDF } from "jspdf";

export interface EmployeeBadgePdfParams {
  badgeElement?: HTMLElement | null;
  qrElement?: SVGSVGElement | null;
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

export interface CanvasContrastResult {
  valid: boolean;
  darkRatio: number;
  lightRatio: number;
  sampledPixels: number;
}

const DEFAULT_REVOKE_DELAY_MS = 60_000;

const waitForNextPaint = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    } else {
      setTimeout(resolve, 16);
    }
  });

const sanitizeFileBase = (raw: string): string => {
  const cleaned = (raw || "Collaborateur")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `Badge_${cleaned || "FINOPS"}`;
};

const sanitizeFileName = (raw: string, ext: "pdf" | "png" = "pdf"): string =>
  `${sanitizeFileBase(raw)}.${ext}`;

/**
 * Detects mobile/tablet browsers (iOS Safari, Android Chrome, mobile WebViews)
 * where html-to-image SVG <foreignObject> capture frequently produces blank white PNGs.
 */
export function isMobileBrowser(
  userAgent?: string,
  maxTouchPoints?: number,
  innerWidth?: number
): boolean {
  const ua =
    typeof userAgent === "string"
      ? userAgent
      : typeof navigator !== "undefined"
      ? navigator.userAgent || ""
      : "";
  const touchPoints =
    typeof maxTouchPoints === "number"
      ? maxTouchPoints
      : typeof navigator !== "undefined"
      ? navigator.maxTouchPoints || 0
      : 0;
  const width =
    typeof innerWidth === "number"
      ? innerWidth
      : typeof window !== "undefined"
      ? window.innerWidth
      : 1280;

  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua)) {
    return true;
  }
  // iPadOS desktop-mode UA reports Macintosh + touchPoints > 1
  if (/Macintosh/i.test(ua) && touchPoints > 1) {
    return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia("(pointer: coarse)").matches && width < 1024) {
        return true;
      }
    } catch {
      // Ignore matchMedia errors in restricted environments
    }
  }
  return false;
}

/**
 * Verifies that a rendered Canvas 2D surface is NOT blank white or transparent.
 * Requires both light opaque background pixels and dark QR/content pixels.
 */
export function verifyCanvasHasQrContrast(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): CanvasContrastResult {
  if (width <= 0 || height <= 0 || typeof ctx.getImageData !== "function") {
    return { valid: false, darkRatio: 0, lightRatio: 0, sampledPixels: 0 };
  }

  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;
  const totalPixels = width * height;
  // Sample stride keeps verification < 2ms even on 1024x1024 mobile canvases
  const stride = Math.max(1, Math.floor(totalPixels / 16384));

  let sampled = 0;
  let darkCount = 0;
  let lightCount = 0;

  for (let p = 0; p < totalPixels; p += stride) {
    const idx = p * 4;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const a = data[idx + 3];
    sampled += 1;

    if (a >= 200) {
      if (r < 90 && g < 90 && b < 90) {
        darkCount += 1;
      } else if (r > 200 && g > 200 && b > 200) {
        lightCount += 1;
      }
    }
  }

  if (sampled === 0) {
    return { valid: false, darkRatio: 0, lightRatio: 0, sampledPixels: 0 };
  }

  const darkRatio = darkCount / sampled;
  const lightRatio = lightCount / sampled;
  return {
    valid: darkRatio >= 0.01 && lightRatio >= 0.15,
    darkRatio,
    lightRatio,
    sampledPixels: sampled,
  };
}

/**
 * Verifies in a browser environment that a PNG DataURL is not a blank white image.
 * Returns true in headless Node environments where DOM Image/Canvas is unavailable.
 */
export async function verifyPngDataUrlHasDarkPixels(dataUrl: string): Promise<boolean> {
  if (!dataUrl || !dataUrl.startsWith("data:image/png")) {
    return false;
  }
  if (typeof document === "undefined" || typeof Image === "undefined") {
    return dataUrl.length > 500;
  }

  return await new Promise<boolean>((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = Math.min(256, Math.max(32, img.naturalWidth || img.width || 128));
        const h = Math.min(256, Math.max(32, img.naturalHeight || img.height || 128));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(false);
          return;
        }
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const contrast = verifyCanvasHasQrContrast(ctx, w, h);
        resolve(contrast.valid);
      } catch {
        resolve(false);
      }
    };
    img.onerror = () => resolve(false);
    img.src = dataUrl;
  });
}

function parseSvgViewBox(svgEl: SVGSVGElement): { x: number; y: number; w: number; h: number } {
  const vb = svgEl.getAttribute("viewBox");
  if (vb) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map((n) => Number(n));
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
      return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
    }
  }
  const attrW = Number(svgEl.getAttribute("width")) || 256;
  const attrH = Number(svgEl.getAttribute("height")) || 256;
  return { x: 0, y: 0, w: attrW > 0 ? attrW : 256, h: attrH > 0 ? attrH : 256 };
}

function isLightFill(fill: string | null): boolean {
  if (!fill) return false;
  const normalized = fill.trim().toLowerCase();
  return (
    normalized === "none" ||
    normalized === "transparent" ||
    normalized === "#fff" ||
    normalized === "#ffffff" ||
    normalized === "white" ||
    normalized === "rgb(255, 255, 255)" ||
    normalized === "rgb(255,255,255)"
  );
}

/**
 * Strategy 1: Direct Canvas 2D vector rasterization of QR SVG <path> and <rect> elements.
 * 100% immune to iOS Safari / Android Chrome SVG-in-Image blanking and canvas tainting.
 */
function renderSvgVectorPathsToCanvas(
  svgEl: SVGSVGElement,
  sizePx: number
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;

  const paths = Array.from(svgEl.querySelectorAll("path"));
  const rects = Array.from(svgEl.querySelectorAll("rect"));
  if (paths.length === 0 && rects.length === 0) return null;

  const canvas = document.createElement("canvas");
  canvas.width = sizePx;
  canvas.height = sizePx;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // Opaque white background + 4% quiet zone margin for reliable mobile QR scanning
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, sizePx, sizePx);

  const vb = parseSvgViewBox(svgEl);
  const padding = Math.round(sizePx * 0.04);
  const drawSize = sizePx - padding * 2;
  const scaleX = drawSize / vb.w;
  const scaleY = drawSize / vb.h;
  const scale = Math.min(scaleX, scaleY);
  const offsetX = padding + (drawSize - vb.w * scale) / 2 - vb.x * scale;
  const offsetY = padding + (drawSize - vb.h * scale) / 2 - vb.y * scale;

  ctx.save();
  ctx.translate(offsetX, offsetY);
  ctx.scale(scale, scale);

  let drewDarkShape = false;

  for (const pathEl of paths) {
    const d = pathEl.getAttribute("d");
    const fill = pathEl.getAttribute("fill");
    if (!d || isLightFill(fill)) continue;
    if (typeof Path2D !== "undefined") {
      ctx.fillStyle = "#000000";
      ctx.fill(new Path2D(d));
      drewDarkShape = true;
    }
  }

  for (const rectEl of rects) {
    const fill = rectEl.getAttribute("fill");
    if (isLightFill(fill)) continue;
    const rx = Number(rectEl.getAttribute("x") || 0);
    const ry = Number(rectEl.getAttribute("y") || 0);
    const rw = Number(rectEl.getAttribute("width") || 0);
    const rh = Number(rectEl.getAttribute("height") || 0);
    if (rw > 0 && rh > 0 && !(rw >= vb.w && rh >= vb.h)) {
      ctx.fillStyle = "#000000";
      ctx.fillRect(rx, ry, rw, rh);
      drewDarkShape = true;
    }
  }

  ctx.restore();

  if (!drewDarkShape) return null;
  const contrast = verifyCanvasHasQrContrast(ctx, sizePx, sizePx);
  return contrast.valid ? canvas : null;
}

/**
 * Strategy 2: Serialized SVG -> Image -> Canvas 2D with explicit xmlns/viewBox/decode()
 * and pixel-contrast verification.
 */
async function renderSvgImageToCanvas(
  svgEl: SVGSVGElement,
  sizePx: number
): Promise<HTMLCanvasElement | null> {
  if (typeof XMLSerializer === "undefined" || typeof document === "undefined" || typeof Image === "undefined") {
    return null;
  }

  try {
    const cloned = svgEl.cloneNode(true) as SVGSVGElement;
    if (!cloned.getAttribute("xmlns")) {
      cloned.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }
    const vb = parseSvgViewBox(svgEl);
    if (!cloned.getAttribute("viewBox")) {
      cloned.setAttribute("viewBox", `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
    }
    cloned.setAttribute("width", String(sizePx));
    cloned.setAttribute("height", String(sizePx));

    const svgString = new XMLSerializer().serializeToString(cloned);
    const svgBase64 = btoa(unescape(encodeURIComponent(svgString)));
    const svgDataUrl = `data:image/svg+xml;base64,${svgBase64}`;

    return await new Promise<HTMLCanvasElement | null>((resolve) => {
      const img = new Image();
      img.onload = async () => {
        try {
          if (typeof img.decode === "function") {
            await img.decode().catch(() => {});
          }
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

          const contrast = verifyCanvasHasQrContrast(ctx, sizePx, sizePx);
          resolve(contrast.valid ? canvas : null);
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

/**
 * Rasterizes a rendered QR <svg> element into a verified, high-contrast PNG DataURL
 * (opaque #ffffff background + #000000 QR modules).
 * Throws an explicit error if an SVG is supplied but renders blank/white.
 */
export async function renderSvgElementToVerifiedQrPng(
  svgEl: SVGSVGElement | null | undefined,
  sizePx = 512
): Promise<string | null> {
  if (!svgEl) return null;

  // Strategy 1: Direct vector Path2D/rect rasterization (mobile WebKit/Chrome safe)
  const vectorCanvas = renderSvgVectorPathsToCanvas(svgEl, sizePx);
  if (vectorCanvas) {
    return vectorCanvas.toDataURL("image/png");
  }

  // Strategy 2: Serialized SVG Image fallback with pixel-contrast verification
  const imgCanvas = await renderSvgImageToCanvas(svgEl, sizePx);
  if (imgCanvas) {
    return imgCanvas.toDataURL("image/png");
  }

  throw new Error(
    "Échec de génération du QR code : l'image générée est vide ou blanche. Veuillez réessayer."
  );
}

/**
 * Mobile-safe Blob download with delayed URL.revokeObjectURL (60s)
 * so iOS Safari and Android Chrome never truncate or blank out the file.
 */
export function deliverBlobDownload(
  blob: Blob,
  fileName: string,
  revokeDelayMs: number = DEFAULT_REVOKE_DELAY_MS
): void {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error("Téléchargement indisponible dans cet environnement.");
  }

  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  setTimeout(() => {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Ignore cleanup error
    }
  }, revokeDelayMs);
}

function savePdfSafely(pdf: jsPDF, fileName: string, mobile: boolean): void {
  if (mobile && typeof (pdf as any).output === "function" && typeof document !== "undefined") {
    try {
      const pdfBlob = (pdf as any).output("blob") as Blob;
      if (pdfBlob && pdfBlob.size > 0) {
        deliverBlobDownload(pdfBlob, fileName, DEFAULT_REVOKE_DELAY_MS);
        return;
      }
    } catch {
      // Fallback to standard jsPDF save if blob output is unsupported
    }
  }
  pdf.save(fileName);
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
  pdf.text(`Identifiant Titulaire: ${String(employeeId || "").toUpperCase()}`, pdfWidth / 2, pdfHeight - 6, {
    align: "center",
  });
}

async function generateVectorFallbackBadgePdf(
  params: EmployeeBadgePdfParams,
  qrPngDataUrl: string | null,
  fileName: string,
  mobile: boolean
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

  // QR Frame (pure white background, crisp dark border)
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
  savePdfSafely(pdf, fileName, mobile);
}

function resolveQrSvgFromParams(params: EmployeeBadgePdfParams): SVGSVGElement | null {
  if (params.qrElement) return params.qrElement;
  const element = params.badgeElement || null;
  if (!element) return null;
  return (
    (element.querySelector('[data-qr-svg-host="true"] svg') as SVGSVGElement | null) ||
    (element.querySelector("svg") as SVGSVGElement | null)
  );
}

/**
 * Exports a high-fidelity employee QR badge PDF.
 * - On mobile browsers (iOS Safari / Android Chrome), bypasses fragile html-to-image <foreignObject>
 *   capture and directly builds the deterministic vector jsPDF + verified high-contrast QR Canvas.
 * - On desktop, verifies that html-to-image output is non-blank before embedding, falling back
 *   automatically to the deterministic vector + verified QR pipeline if blank or failed.
 */
export async function exportEmployeeBadgePdf(params: EmployeeBadgePdfParams): Promise<void> {
  if (!params.badge?.qrPayload || !params.badge.qrPayload.trim()) {
    throw new Error("Aucun badge actif n'est disponible pour le téléchargement.");
  }

  const fileName = params.fileName || sanitizeFileName(params.employee.name, "pdf");
  const element = params.badgeElement || null;
  const mobile = isMobileBrowser();
  const qrSvgElement = resolveQrSvgFromParams(params);

  // On desktop only, attempt html-to-image capture with strict non-blank verification
  if (element && !mobile) {
    const prevDisplay = element.style.display;
    const prevPosition = element.style.position;
    const prevLeft = element.style.left;
    const prevTop = element.style.top;
    const prevPointerEvents = element.style.pointerEvents;
    const prevZIndex = element.style.zIndex;

    const wasHidden =
      prevDisplay === "none" ||
      (typeof window !== "undefined" &&
        typeof window.getComputedStyle === "function" &&
        window.getComputedStyle(element).display === "none");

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

      const isNonBlank =
        Boolean(dataUrl && dataUrl.startsWith("data:image/png") && dataUrl.length > 500) &&
        (await verifyPngDataUrlHasDarkPixels(dataUrl));

      if (isNonBlank) {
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
        savePdfSafely(pdf, fileName, mobile);
        return;
      }
      console.warn("[generateBadgePdf] Captured PNG appeared blank/white; switching to deterministic vector QR PDF.");
    } catch (err) {
      console.warn("[generateBadgePdf] html-to-image capture failed, using deterministic vector jsPDF fallback:", err);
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

  // Deterministic vector jsPDF + verified high-contrast QR Canvas (primary path on mobile, fallback on desktop)
  await waitForNextPaint();
  const qrPng = await renderSvgElementToVerifiedQrPng(qrSvgElement, 512);
  await generateVectorFallbackBadgePdf(params, qrPng, fileName, mobile);
}

function dataUrlToBlob(dataUrl: string): Blob {
  const parts = dataUrl.split(",");
  const mimeMatch = parts[0].match(/:(.*?);/);
  const mime = mimeMatch ? mimeMatch[1] : "image/png";
  const binary = atob(parts[1] || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/**
 * Exports a crisp, high-DPI, mobile-safe PNG badge card built purely with Canvas 2D
 * and verified #000000-on-#ffffff QR rasterization (never relies on html-to-image <foreignObject>).
 */
export async function exportEmployeeBadgePng(params: EmployeeBadgePdfParams): Promise<string> {
  if (!params.badge?.qrPayload || !params.badge.qrPayload.trim()) {
    throw new Error("Aucun badge actif n'est disponible pour le téléchargement.");
  }
  if (typeof document === "undefined") {
    throw new Error("Export PNG indisponible dans cet environnement.");
  }

  const qrSvgElement = resolveQrSvgFromParams(params);
  if (!qrSvgElement) {
    throw new Error("Le QR code du badge n'est pas encore prêt à l'écran. Patientez un instant puis réessayez.");
  }

  await waitForNextPaint();

  // Render verified high-contrast QR on opaque white background
  const qrCanvas =
    renderSvgVectorPathsToCanvas(qrSvgElement, 460) ||
    (await renderSvgImageToCanvas(qrSvgElement, 460));

  if (!qrCanvas) {
    throw new Error("Échec de génération du QR code : l'image générée est vide ou blanche.");
  }

  const cardW = 800;
  const cardH = 1120;
  const canvas = document.createElement("canvas");
  canvas.width = cardW;
  canvas.height = cardH;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Impossible d'initialiser le moteur graphique Canvas 2D.");
  }

  // Opaque white card background
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, cardW, cardH);

  // Subtle outer frame
  ctx.strokeStyle = "#e2e8f0";
  ctx.lineWidth = 16;
  ctx.strokeRect(8, 8, cardW - 16, cardH - 16);

  // Header
  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 36px sans-serif";
  ctx.textAlign = "left";
  ctx.fillText("FINOPS ERP", 56, 84);

  ctx.fillStyle = "#64748b";
  ctx.font = "bold 18px sans-serif";
  ctx.fillText("ENTERPRISE IDENTITY BADGE", 56, 114);

  // Divider
  ctx.strokeStyle = "#f1f5f9";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(56, 144);
  ctx.lineTo(cardW - 56, 144);
  ctx.stroke();

  // QR Frame + Verified QR Canvas
  const qrBoxSize = 480;
  const qrBoxX = (cardW - qrBoxSize) / 2;
  const qrBoxY = 190;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(qrBoxX, qrBoxY, qrBoxSize, qrBoxSize);
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = 8;
  ctx.strokeRect(qrBoxX, qrBoxY, qrBoxSize, qrBoxSize);

  ctx.drawImage(qrCanvas, qrBoxX + 10, qrBoxY + 10, qrBoxSize - 20, qrBoxSize - 20);

  // HMAC Signature Pill
  const sigText = `HMAC:${(params.badge.signature || "SIGNED").substring(0, 8)}`;
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(cardW / 2 - 120, qrBoxY + qrBoxSize - 20, 240, 42);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 20px monospace";
  ctx.textAlign = "center";
  ctx.fillText(sigText, cardW / 2, qrBoxY + qrBoxSize + 8);

  // Holder identity
  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 42px sans-serif";
  ctx.fillText(String(params.employee.name || "Collaborateur").toUpperCase(), cardW / 2, 765, cardW - 96);

  ctx.fillStyle = "#0891b2";
  ctx.font = "bold 24px monospace";
  ctx.fillText(String(params.employee.role || "EMPLOYEE").toUpperCase(), cardW / 2, 815, cardW - 96);

  const locationParts = [params.branchName, params.deptName].filter(Boolean);
  if (locationParts.length > 0) {
    ctx.fillStyle = "#64748b";
    ctx.font = "600 22px sans-serif";
    ctx.fillText(locationParts.join(" • "), cardW / 2, 865, cardW - 96);
  }

  ctx.fillStyle = "#94a3b8";
  ctx.font = "20px monospace";
  ctx.fillText(`ID: ${String(params.employee.id || "").toUpperCase()}`, cardW / 2, 912);

  // Footer
  ctx.strokeStyle = "#f1f5f9";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(56, 985);
  ctx.lineTo(cardW - 56, 985);
  ctx.stroke();

  ctx.fillStyle = "#94a3b8";
  ctx.font = "bold 16px monospace";
  ctx.fillText("CERTIFICATION SÉCURITÉ NIVEAU 4 • SSOT VERIFIED", cardW / 2, 1035);

  // Final contrast verification before download
  const finalContrast = verifyCanvasHasQrContrast(ctx, cardW, cardH);
  if (!finalContrast.valid) {
    throw new Error("Échec de vérification de l'image PNG du badge : contenu blanc détecté.");
  }

  const dataUrl = canvas.toDataURL("image/png");
  const fileName = params.fileName
    ? params.fileName.replace(/\.pdf$/i, ".png")
    : sanitizeFileName(params.employee.name, "png");

  const blob = await new Promise<Blob>((resolve) => {
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((b) => resolve(b || dataUrlToBlob(dataUrl)), "image/png");
    } else {
      resolve(dataUrlToBlob(dataUrl));
    }
  });

  deliverBlobDownload(blob, fileName, DEFAULT_REVOKE_DELAY_MS);
  return dataUrl;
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

    const isNonBlank = await verifyPngDataUrlHasDarkPixels(dataUrl);
    if (!isNonBlank) {
      throw new Error("L'image générée du badge est blanche ou invalide.");
    }

    const pdf = new jsPDF({
      orientation: "portrait",
      unit: "mm",
      format: [54, 85.6],
    });

    pdf.addImage(dataUrl, "PNG", 0, 0, 54, 85.6);
    savePdfSafely(pdf, fileName, isMobileBrowser());
  } catch (error) {
    console.error("PDF generation failed:", error);
    throw error;
  }
}
