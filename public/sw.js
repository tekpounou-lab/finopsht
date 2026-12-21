/* eslint-disable no-restricted-globals */
/**
 * FINOPS ERP — Security-Hardened Progressive Web App Service Worker
 *
 * Security Guarantees (FINOPS Gate PWA-1):
 * 1. NEVER caches /api/*, Firebase Auth, Firestore, financial/payroll/HR data,
 *    tokens, sessions, cookies, or any cross-origin request.
 * 2. NEVER caches authenticated HTML navigation responses — navigation always
 *    hits the live server first, falling back ONLY to static /offline.html
 *    (which contains zero user, tenant, or financial data).
 * 3. NEVER forces a silent mid-operation reload — new versions wait for explicit
 *    user confirmation via FINOPS_SKIP_WAITING.
 * 4. Only caches strictly allowlisted public static shell assets on same origin.
 */

const SW_VERSION = "__FINOPS_SW_VERSION__";
const STATIC_CACHE_PREFIX = "finops-static-shell-";
const STATIC_CACHE_NAME = `${STATIC_CACHE_PREFIX}${SW_VERSION}`;

const PRECACHE_ASSETS = /* __FINOPS_PRECACHE_ASSETS__ */ [
  "/manifest.webmanifest",
  "/offline.html",
  "/icons/icon.svg",
  "/icons/favicon-32x32.png",
  "/icons/apple-touch-icon.png",
  "/icons/icon-192x192.png",
  "/icons/icon-512x512.png",
  "/icons/icon-maskable-192x192.png",
  "/icons/icon-maskable-512x512.png"
];

const EXCLUDED_PATH_PREFIXES = [
  "/api",
  "/__/auth",
  "/__/firebase",
  "/auth",
  "/oauth",
  "/session",
  "/logout",
  "/force-logout"
];

const SENSITIVE_REQUEST_HEADERS = [
  "authorization",
  "x-business-id",
  "x-csrf-token",
  "idempotency-key",
  "x-client-session-id"
];

const ALLOWED_STATIC_ASSET_EXT = /\.(?:js|mjs|css|woff|woff2|svg|png|ico)$/i;
const ALLOWED_ICON_EXT = /\.(?:png|svg|ico)$/i;
const FORBIDDEN_CONTENT_TYPES = [
  "application/json",
  "text/event-stream",
  "application/octet-stream",
  "application/pdf",
  "text/csv",
  "application/vnd.openxmlformats-officedocument"
];

function isExcludedPath(pathname) {
  const lower = (pathname || "").toLowerCase();
  if (!lower || lower === "/sw.js" || lower === "/service-worker.js") {
    return true;
  }
  return EXCLUDED_PATH_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`)
  );
}

function hasSensitiveHeaders(request) {
  if (!request || !request.headers) return false;
  for (let i = 0; i < SENSITIVE_REQUEST_HEADERS.length; i++) {
    if (request.headers.get(SENSITIVE_REQUEST_HEADERS[i])) {
      return true;
    }
  }
  return false;
}

function isAllowlistedStaticAsset(url) {
  if (url.origin !== self.location.origin) return false;
  if (isExcludedPath(url.pathname)) return false;
  if (url.search && url.search.length > 0) return false;

  if (url.pathname === "/manifest.webmanifest" || url.pathname === "/offline.html") {
    return true;
  }
  if (url.pathname.startsWith("/icons/") && ALLOWED_ICON_EXT.test(url.pathname)) {
    return true;
  }
  if (url.pathname.startsWith("/assets/") && ALLOWED_STATIC_ASSET_EXT.test(url.pathname)) {
    return true;
  }
  return false;
}

function isSafeCacheableResponse(response, pathname) {
  if (!response || !response.ok || response.status !== 200) return false;
  if (response.type !== "basic") return false;
  if (isExcludedPath(pathname)) return false;

  const cacheControl = (response.headers.get("cache-control") || "").toLowerCase();
  if (cacheControl.includes("no-store") || cacheControl.includes("private")) {
    return false;
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (pathname === "/manifest.webmanifest") {
    return (
      contentType.includes("application/manifest+json") ||
      contentType.includes("application/json") ||
      contentType === ""
    );
  }
  if (pathname === "/offline.html") {
    return contentType.includes("text/html") || contentType === "";
  }
  if (contentType.includes("text/html")) {
    return false;
  }
  for (let i = 0; i < FORBIDDEN_CONTENT_TYPES.length; i++) {
    if (contentType.includes(FORBIDDEN_CONTENT_TYPES[i])) {
      return false;
    }
  }
  return true;
}

self.addEventListener("install", (event) => {
  // Intentionally do NOT call self.skipWaiting() unconditionally here so an active
  // financial session or form is never interrupted silently by a background update.
  event.waitUntil(
    caches.open(STATIC_CACHE_NAME).then(async (cache) => {
      const uniqueAssets = Array.from(new Set(PRECACHE_ASSETS));
      await Promise.all(
        uniqueAssets.map(async (assetUrl) => {
          try {
            const req = new Request(assetUrl, { cache: "reload", credentials: "same-origin" });
            const res = await fetch(req);
            const parsed = new URL(assetUrl, self.location.origin);
            if (isSafeCacheableResponse(res, parsed.pathname)) {
              await cache.put(parsed.pathname, res.clone());
            }
          } catch {
            // Non-fatal in dev mode when hashed assets are absent
          }
        })
      );
    })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== STATIC_CACHE_NAME)
            .map((oldKey) => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  const data = event && event.data;
  if (!data || typeof data !== "object") return;

  if (data.type === "FINOPS_SKIP_WAITING") {
    self.skipWaiting();
    return;
  }

  if (data.type === "FINOPS_LOGOUT_CLEANUP") {
    // Defense-in-depth: remove any unexpected cache bucket on user sign-out
    // while keeping strictly public static shell assets (icons & offline screen).
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== STATIC_CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
    );
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;

  // 1. Mutations (POST/PUT/PATCH/DELETE) always bypass SW — never queued or simulated offline
  if (!request || request.method !== "GET") {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // 2. Cross-origin traffic (Firestore, Firebase Auth, third-party APIs) always bypasses SW
  if (url.origin !== self.location.origin) {
    return;
  }

  // 3. Excluded API, auth, session, and SW script paths always hit the real network
  if (isExcludedPath(url.pathname) || hasSensitiveHeaders(request)) {
    return;
  }

  // 4. Document navigations (/, /dashboard, /dashboard?tab=performance, /login, etc.):
  //    ALWAYS network-first, NEVER cached. Fallback ONLY to static zero-data /offline.html.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(STATIC_CACHE_NAME);
        const offlinePage = await cache.match("/offline.html");
        if (offlinePage) {
          return offlinePage;
        }
        return new Response(
          "<!doctype html><html lang='fr'><head><meta charset='utf-8'><title>FINOPS — Hors ligne</title></head><body style='background:#020617;color:#f8fafc;font-family:sans-serif;padding:2rem;text-align:center'><h1>Connexion Internet requise</h1><p>FINOPS nécessite une connexion active au serveur.</p><button onclick='location.reload()'>Réessayer</button></body></html>",
          {
            status: 503,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store"
            }
          }
        );
      })
    );
    return;
  }

  // 5. Strictly allowlisted public static assets only (fail-closed for everything else)
  if (!isAllowlistedStaticAsset(url)) {
    return;
  }

  // Content-hashed Vite /assets/* bundles: cache-first with safe validation
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.open(STATIC_CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(url.pathname);
        if (cached) {
          return cached;
        }
        const networkResponse = await fetch(request);
        if (isSafeCacheableResponse(networkResponse, url.pathname)) {
          await cache.put(url.pathname, networkResponse.clone());
        }
        return networkResponse;
      })
    );
    return;
  }

  // Public shell files (/manifest.webmanifest, /offline.html, /icons/*):
  // Network-first with static cache fallback so icon/manifest updates propagate cleanly
  event.respondWith(
    caches.open(STATIC_CACHE_NAME).then(async (cache) => {
      try {
        const networkResponse = await fetch(request);
        if (isSafeCacheableResponse(networkResponse, url.pathname)) {
          await cache.put(url.pathname, networkResponse.clone());
        }
        return networkResponse;
      } catch (err) {
        const cached = await cache.match(url.pathname);
        if (cached) {
          return cached;
        }
        throw err;
      }
    })
  );
});
