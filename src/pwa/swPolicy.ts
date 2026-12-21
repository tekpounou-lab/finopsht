/**
 * FINOPS ERP — PWA Service Worker Security & Caching Policy
 *
 * Single source of truth for strict fail-closed caching boundaries.
 * Mirrored in public/sw.js and directly verified by automated security tests.
 *
 * Non-negotiable invariants:
 * - Never cache authenticated API responses (/api/*), Firestore traffic, Firebase Auth,
 *   financial/payroll/HR payloads, sessions, tokens, cookies, or multi-tenant data.
 * - Never cache HTML navigation responses (prevents stale cross-user views after logout).
 * - Only cache strictly allowlisted public static shell assets on the same origin.
 */

export const STATIC_SHELL_PRECACHE_ALLOWLIST: readonly string[] = [
  "/manifest.webmanifest",
  "/offline.html",
  "/icons/icon.svg",
  "/icons/favicon-32x32.png",
  "/icons/apple-touch-icon.png",
  "/icons/icon-192x192.png",
  "/icons/icon-512x512.png",
  "/icons/icon-maskable-192x192.png",
  "/icons/icon-maskable-512x512.png",
];

const EXCLUDED_PATH_PREFIXES: readonly string[] = [
  "/api",
  "/__/auth",
  "/__/firebase",
  "/auth",
  "/oauth",
  "/session",
  "/logout",
  "/force-logout",
];

const SENSITIVE_REQUEST_HEADERS: readonly string[] = [
  "authorization",
  "x-business-id",
  "x-csrf-token",
  "idempotency-key",
  "x-client-session-id",
];

const ALLOWED_STATIC_ASSET_EXTENSIONS = /\.(?:js|mjs|css|woff|woff2|svg|png|ico)$/i;
const ALLOWED_ICON_EXTENSIONS = /\.(?:png|svg|ico)$/i;

const FORBIDDEN_CONTENT_TYPES: readonly string[] = [
  "application/json",
  "text/event-stream",
  "application/octet-stream",
  "application/pdf",
  "text/csv",
  "application/vnd.openxmlformats-officedocument",
];

export interface FetchPolicyInput {
  method: string;
  url: string;
  origin: string;
  mode?: string;
  headers?: Record<string, string | null | undefined>;
}

export interface ResponsePolicyInput {
  status: number;
  type?: string;
  cacheControl?: string | null;
  contentType?: string | null;
  hasSetCookie?: boolean;
  pathname: string;
}

export function isSensitiveOrExcludedPath(pathname: string): boolean {
  const normalized = (pathname || "").toLowerCase();
  if (!normalized || normalized === "/sw.js" || normalized === "/service-worker.js") {
    return true;
  }
  return EXCLUDED_PATH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

export function isCacheableStaticAssetUrl(url: URL, origin: string): boolean {
  if (url.origin !== origin) {
    return false;
  }

  const pathname = url.pathname;
  if (isSensitiveOrExcludedPath(pathname)) {
    return false;
  }

  // Never cache URLs carrying query strings (e.g., connectivity pings or dynamic filters)
  if (url.search && url.search.length > 0) {
    return false;
  }

  if (pathname === "/manifest.webmanifest" || pathname === "/offline.html") {
    return true;
  }

  if (pathname.startsWith("/icons/") && ALLOWED_ICON_EXTENSIONS.test(pathname)) {
    return true;
  }

  if (pathname.startsWith("/assets/") && ALLOWED_STATIC_ASSET_EXTENSIONS.test(pathname)) {
    return true;
  }

  return false;
}

export function shouldBypassServiceWorkerFetch(input: FetchPolicyInput): boolean {
  // 1. Only GET requests may ever be handled by the SW (mutations always hit network directly)
  if ((input.method || "GET").toUpperCase() !== "GET") {
    return true;
  }

  let parsed: URL;
  try {
    parsed = new URL(input.url, input.origin);
  } catch {
    return true;
  }

  // 2. Strictly same-origin only (automatically excludes Firestore, Firebase Auth, Analytics, 3P APIs)
  if (parsed.origin !== input.origin) {
    return true;
  }

  // 3. Never intercept excluded API/auth/SW paths
  if (isSensitiveOrExcludedPath(parsed.pathname)) {
    return true;
  }

  // 4. Never intercept requests with authentication, tenant, CSRF, or idempotency headers
  if (input.headers) {
    for (const [key, val] of Object.entries(input.headers)) {
      if (val && SENSITIVE_REQUEST_HEADERS.includes(key.toLowerCase())) {
        return true;
      }
    }
  }

  // 5. Navigation requests are handled network-first with offline fallback (never cached)
  if (input.mode === "navigate") {
    return false;
  }

  // 6. All other non-allowlisted requests bypass SW completely (fail-closed)
  return !isCacheableStaticAssetUrl(parsed, input.origin);
}

export function shouldCacheResponse(res: ResponsePolicyInput): boolean {
  if (res.status !== 200) {
    return false;
  }

  if (res.type && res.type !== "basic") {
    return false;
  }

  if (res.hasSetCookie) {
    return false;
  }

  if (isSensitiveOrExcludedPath(res.pathname)) {
    return false;
  }

  const cacheControl = (res.cacheControl || "").toLowerCase();
  if (cacheControl.includes("no-store") || cacheControl.includes("private")) {
    return false;
  }

  const contentType = (res.contentType || "").toLowerCase();
  if (res.pathname === "/manifest.webmanifest") {
    return (
      contentType.includes("application/manifest+json") ||
      contentType.includes("application/json") ||
      contentType === ""
    );
  }

  if (res.pathname === "/offline.html") {
    return contentType.includes("text/html") || contentType === "";
  }

  if (FORBIDDEN_CONTENT_TYPES.some((forbidden) => contentType.includes(forbidden))) {
    return false;
  }

  // Never cache arbitrary HTML documents into runtime cache
  if (contentType.includes("text/html")) {
    return false;
  }

  return true;
}

export interface ManifestValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateWebManifest(manifest: unknown): ManifestValidationResult {
  const errors: string[] = [];
  if (!manifest || typeof manifest !== "object") {
    return { valid: false, errors: ["Manifest must be a JSON object."] };
  }

  const m = manifest as Record<string, unknown>;
  if (typeof m.name !== "string" || m.name.trim().length === 0) {
    errors.push("Missing required field: name");
  }
  if (typeof m.short_name !== "string" || m.short_name.trim().length === 0) {
    errors.push("Missing required field: short_name");
  } else if (m.short_name.trim().length > 12) {
    errors.push("short_name exceeds recommended 12 character limit");
  }
  if (typeof m.id !== "string" || !m.id.startsWith("/")) {
    errors.push("Missing or invalid field: id");
  }
  if (typeof m.start_url !== "string" || !m.start_url.startsWith("/")) {
    errors.push("Missing or invalid field: start_url");
  }
  if (typeof m.scope !== "string" || !m.scope.startsWith("/")) {
    errors.push("Missing or invalid field: scope");
  }
  if (m.display !== "standalone") {
    errors.push("display must be 'standalone'");
  }
  if (typeof m.theme_color !== "string" || !m.theme_color.startsWith("#")) {
    errors.push("Missing or invalid theme_color");
  }
  if (typeof m.background_color !== "string" || !m.background_color.startsWith("#")) {
    errors.push("Missing or invalid background_color");
  }

  const icons = Array.isArray(m.icons) ? m.icons : [];
  if (icons.length === 0) {
    errors.push("Manifest must declare icons");
  } else {
    let has192Any = false;
    let has512Any = false;
    let hasMaskable = false;

    for (const icon of icons) {
      if (!icon || typeof icon !== "object") {
        errors.push("Invalid icon entry");
        continue;
      }
      const ic = icon as Record<string, unknown>;
      const sizes = String(ic.sizes || "");
      const type = String(ic.type || "");
      const purpose = String(ic.purpose || "any").trim();

      if (purpose.includes("any") && purpose.includes("maskable")) {
        errors.push(`Icon ${String(ic.src || "")} must not combine 'any maskable' purposes`);
      }
      if (type === "image/png" && sizes.includes("192x192") && purpose === "any") {
        has192Any = true;
      }
      if (type === "image/png" && sizes.includes("512x512") && purpose === "any") {
        has512Any = true;
      }
      if (type === "image/png" && purpose === "maskable" && (sizes.includes("192x192") || sizes.includes("512x512"))) {
        hasMaskable = true;
      }
    }

    if (!has192Any) errors.push("Missing 192x192 PNG icon with purpose 'any'");
    if (!has512Any) errors.push("Missing 512x512 PNG icon with purpose 'any'");
    if (!hasMaskable) errors.push("Missing maskable PNG icon (192x192 or 512x512)");
  }

  return { valid: errors.length === 0, errors };
}
