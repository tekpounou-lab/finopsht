import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  isCacheableStaticAssetUrl,
  isSensitiveOrExcludedPath,
  shouldBypassServiceWorkerFetch,
  shouldCacheResponse,
  validateWebManifest,
} from "../../../pwa/swPolicy";
import { createPwaManager, type BeforeInstallPromptEvent, type PwaState } from "../../../pwa/pwaManager";

const ROOT = process.cwd();
const PUBLIC_DIR = path.join(ROOT, "public");

function readPngDimensions(filePath: string): { width: number; height: number; isValidPng: boolean } {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const isValidPng = buf.length >= 24 && buf.subarray(0, 8).equals(sig) && buf.subarray(12, 16).toString("ascii") === "IHDR";
  return {
    isValidPng,
    width: isValidPng ? buf.readUInt32BE(16) : 0,
    height: isValidPng ? buf.readUInt32BE(20) : 0,
  };
}

/**
 * Loads public/sw.js inside an isolated VM ServiceWorkerGlobalScope harness
 * so we execute the REAL service worker script and verify caching, security exclusions,
 * offline navigation fallback, and update activation behavior.
 */
function createServiceWorkerHarness(options?: {
  fetchImpl?: (input: any) => Promise<any>;
  initialCaches?: Record<string, Record<string, any>>;
}) {
  const listeners: Record<string, Array<(event: any) => void>> = {};
  const cacheStore = new Map<string, Map<string, any>>();

  if (options?.initialCaches) {
    for (const [cacheName, entries] of Object.entries(options.initialCaches)) {
      cacheStore.set(cacheName, new Map(Object.entries(entries)));
    }
  }

  let skipWaitingCalled = 0;
  let clientsClaimCalled = 0;

  const cachesApi = {
    open: async (name: string) => {
      if (!cacheStore.has(name)) {
        cacheStore.set(name, new Map());
      }
      const bucket = cacheStore.get(name)!;
      return {
        match: async (key: string | { url: string }) => {
          const k = typeof key === "string" ? key : new URL(key.url).pathname;
          return bucket.get(k);
        },
        put: async (key: string | { url: string }, val: any) => {
          const k = typeof key === "string" ? key : new URL(key.url).pathname;
          bucket.set(k, val);
        },
      };
    },
    keys: async () => Array.from(cacheStore.keys()),
    delete: async (name: string) => cacheStore.delete(name),
  };

  class FakeHeaders {
    private map = new Map<string, string>();
    constructor(init?: Record<string, string>) {
      if (init) {
        for (const [k, v] of Object.entries(init)) {
          this.map.set(k.toLowerCase(), v);
        }
      }
    }
    get(k: string) {
      return this.map.get(k.toLowerCase()) ?? null;
    }
  }

  class FakeResponse {
    status: number;
    ok: boolean;
    type: string;
    headers: FakeHeaders;
    body: string;
    constructor(body = "", init: { status?: number; type?: string; headers?: Record<string, string> } = {}) {
      this.body = body;
      this.status = init.status ?? 200;
      this.ok = this.status >= 200 && this.status < 300;
      this.type = init.type ?? "basic";
      this.headers = new FakeHeaders(init.headers);
    }
    clone() {
      const copied: Record<string, string> = {};
      ["content-type", "cache-control"].forEach((k) => {
        const v = this.headers.get(k);
        if (v !== null) copied[k] = v;
      });
      return new FakeResponse(this.body, { status: this.status, type: this.type, headers: copied });
    }
    async text() {
      return this.body;
    }
  }

  class FakeRequest {
    url: string;
    method: string;
    mode: string;
    headers: FakeHeaders;
    constructor(url: string, init: { method?: string; mode?: string; headers?: Record<string, string> } = {}) {
      this.url = url.startsWith("http") ? url : `https://finopsht.vercel.app${url}`;
      this.method = (init.method || "GET").toUpperCase();
      this.mode = init.mode || "cors";
      this.headers = new FakeHeaders(init.headers);
    }
  }

  const fetchMock = vi.fn(
    options?.fetchImpl ||
      (async (req: any) => {
        const url = typeof req === "string" ? req : req.url;
        const pathname = new URL(url, "https://finopsht.vercel.app").pathname;
        if (pathname === "/offline.html") {
          return new FakeResponse("<html><body>Hors ligne FINOPS</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (pathname === "/manifest.webmanifest") {
          return new FakeResponse('{"name":"FINOPS"}', {
            status: 200,
            headers: { "content-type": "application/manifest+json; charset=utf-8" },
          });
        }
        return new FakeResponse("static-asset", {
          status: 200,
          headers: { "content-type": "application/javascript" },
        });
      })
  );

  const selfScope: any = {
    location: new URL("https://finopsht.vercel.app/sw.js"),
    caches: cachesApi,
    fetch: fetchMock,
    Request: FakeRequest,
    Response: FakeResponse,
    Headers: FakeHeaders,
    URL,
    skipWaiting: () => {
      skipWaitingCalled++;
      return Promise.resolve();
    },
    clients: {
      claim: () => {
        clientsClaimCalled++;
        return Promise.resolve();
      },
    },
    addEventListener: (type: string, cb: (event: any) => void) => {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(cb);
    },
  };
  selfScope.self = selfScope;

  const swCode = fs.readFileSync(path.join(PUBLIC_DIR, "sw.js"), "utf8");
  vm.runInNewContext(swCode, selfScope, { filename: "public/sw.js" });

  return {
    cacheStore,
    fetchMock,
    FakeRequest,
    FakeResponse,
    getSkipWaitingCount: () => skipWaitingCalled,
    getClientsClaimCount: () => clientsClaimCalled,
    async dispatchLifecycle(type: "install" | "activate" | "message", extra: any = {}) {
      const promises: Promise<any>[] = [];
      const evt = {
        ...extra,
        waitUntil: (p: Promise<any>) => promises.push(p),
      };
      for (const cb of listeners[type] || []) {
        cb(evt);
      }
      await Promise.all(promises);
    },
    async dispatchFetch(request: any): Promise<{ intercepted: boolean; response?: any }> {
      let respondedPromise: Promise<any> | null = null;
      const evt = {
        request,
        respondWith: (p: Promise<any>) => {
          respondedPromise = Promise.resolve(p);
        },
      };
      for (const cb of listeners["fetch"] || []) {
        cb(evt);
      }
      if (!respondedPromise) {
        return { intercepted: false };
      }
      return { intercepted: true, response: await respondedPromise };
    },
  };
}

describe("GATE PWA-1 — Manifest, Icons, Service Worker Security, Updates & Offline Lifecycle", () => {
  describe("1. Web App Manifest & HTML Installability Metadata", () => {
    it("validates public/manifest.webmanifest with FINOPS name, standalone display, scope, and separate any/maskable PNG icons", () => {
      const manifestPath = path.join(PUBLIC_DIR, "manifest.webmanifest");
      expect(fs.existsSync(manifestPath)).toBe(true);

      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const validation = validateWebManifest(manifest);
      expect(validation.errors).toEqual([]);
      expect(validation.valid).toBe(true);

      expect(manifest.name).toBe("FINOPS");
      expect(manifest.short_name).toBe("FINOPS");
      expect(manifest.id).toBe("/");
      expect(manifest.start_url).toBe("/");
      expect(manifest.scope).toBe("/");
      expect(manifest.display).toBe("standalone");
      expect(manifest.theme_color).toBe("#020617");
      expect(manifest.background_color).toBe("#020617");
      expect(manifest.orientation).toBe("any");
    });

    it("verifies every icon referenced in manifest.webmanifest and index.html exists and has valid PNG magic bytes & exact pixel dimensions", () => {
      const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, "manifest.webmanifest"), "utf8"));
      for (const icon of manifest.icons) {
        const iconPath = path.join(PUBLIC_DIR, icon.src.replace(/^\//, ""));
        expect(fs.existsSync(iconPath)).toBe(true);

        const [expectedW, expectedH] = String(icon.sizes).split("x").map(Number);
        const info = readPngDimensions(iconPath);
        expect(info.isValidPng).toBe(true);
        expect(info.width).toBe(expectedW);
        expect(info.height).toBe(expectedH);
      }

      // Also verify iOS apple-touch-icon, favicon PNG, SVG icon, and static offline page
      const appleIcon = readPngDimensions(path.join(PUBLIC_DIR, "icons/apple-touch-icon.png"));
      expect(appleIcon).toEqual({ isValidPng: true, width: 180, height: 180 });

      const faviconPng = readPngDimensions(path.join(PUBLIC_DIR, "icons/favicon-32x32.png"));
      expect(faviconPng).toEqual({ isValidPng: true, width: 32, height: 32 });

      expect(fs.existsSync(path.join(PUBLIC_DIR, "icons/icon.svg"))).toBe(true);
      expect(fs.existsSync(path.join(PUBLIC_DIR, "offline.html"))).toBe(true);
    });

    it("verifies index.html links manifest.webmanifest, theme-color, apple-touch-icon PNG, and preserves title/meta", () => {
      const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
      expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
      expect(html).toContain('<meta name="theme-color" content="#020617" />');
      expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png" />');
      expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
      expect(html).toContain("<title>FinOps (Tek Pou Nou)</title>");
    });

    it("verifies vercel.json and server.ts configure no-cache headers for /sw.js and proper MIME type for /manifest.webmanifest", () => {
      const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8"));
      const swRoute = vercel.routes.find((r: any) => String(r.src).includes("sw"));
      const manifestRoute = vercel.routes.find((r: any) => String(r.src).includes("manifest"));

      expect(swRoute?.headers?.["Cache-Control"]).toContain("no-cache");
      expect(swRoute?.headers?.["Service-Worker-Allowed"]).toBe("/");
      expect(manifestRoute?.headers?.["Content-Type"]).toContain("application/manifest+json");

      const serverSrc = fs.readFileSync(path.join(ROOT, "server.ts"), "utf8");
      expect(serverSrc).toContain('reqPath === "/sw.js"');
      expect(serverSrc).toContain('res.setHeader("Service-Worker-Allowed", "/")');
      expect(serverSrc).toContain('application/manifest+json; charset=utf-8');
    });
  });

  describe("2. Strict FINOPS Security Policy — Zero Caching of API, Firestore, Auth, Financial, or Multi-Tenant Data", () => {
    const ORIGIN = "https://finopsht.vercel.app";

    it("excludes all authenticated API endpoints, mutations, Firestore, Firebase Auth, and sensitive headers", () => {
      const sensitiveCases = [
        { method: "GET", url: `${ORIGIN}/api/transfers/internal` },
        { method: "POST", url: `${ORIGIN}/api/transfers/internal/tr_1/approve` },
        { method: "GET", url: `${ORIGIN}/api/payroll/records?businessId=biz_1` },
        { method: "GET", url: `${ORIGIN}/api/employees` },
        { method: "GET", url: `${ORIGIN}/api/cash/tills` },
        { method: "GET", url: `${ORIGIN}/api/ledger/transactions` },
        { method: "GET", url: `${ORIGIN}/__/auth/handler` },
        { method: "GET", url: `${ORIGIN}/sw.js` },
        { method: "GET", url: "https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel" },
        { method: "POST", url: "https://identitytoolkit.googleapis.com/v1/accounts:lookup" },
        { method: "POST", url: "https://securetoken.googleapis.com/v1/token" },
        { method: "GET", url: `${ORIGIN}/assets/app.js`, headers: { Authorization: "Bearer secret_jwt" } },
        { method: "GET", url: `${ORIGIN}/assets/app.js`, headers: { "x-business-id": "tenant_123" } },
        { method: "GET", url: `${ORIGIN}/manifest.webmanifest?ping=12345` },
      ];

      for (const req of sensitiveCases) {
        expect(
          shouldBypassServiceWorkerFetch({ ...req, origin: ORIGIN }),
          `Expected bypass for ${req.method} ${req.url}`
        ).toBe(true);
      }

      expect(isSensitiveOrExcludedPath("/api/cash/tills")).toBe(true);
      expect(isSensitiveOrExcludedPath("/sw.js")).toBe(true);
      expect(isCacheableStaticAssetUrl(new URL(`${ORIGIN}/dashboard?tab=performance`), ORIGIN)).toBe(false);
      expect(isCacheableStaticAssetUrl(new URL(`${ORIGIN}/assets/index-abc123.js`), ORIGIN)).toBe(true);
      expect(isCacheableStaticAssetUrl(new URL(`${ORIGIN}/icons/icon-192x192.png`), ORIGIN)).toBe(true);
    });

    it("rejects caching of JSON payloads, no-store/private responses, Set-Cookie responses, and arbitrary HTML documents", () => {
      expect(
        shouldCacheResponse({ status: 200, type: "basic", contentType: "application/json", pathname: "/assets/fake.js" })
      ).toBe(false);
      expect(
        shouldCacheResponse({ status: 200, type: "basic", contentType: "text/html", pathname: "/assets/missing.js" })
      ).toBe(false);
      expect(
        shouldCacheResponse({ status: 200, type: "basic", cacheControl: "no-store", contentType: "application/javascript", pathname: "/assets/a.js" })
      ).toBe(false);
      expect(
        shouldCacheResponse({ status: 200, type: "basic", cacheControl: "private, max-age=60", contentType: "application/javascript", pathname: "/assets/a.js" })
      ).toBe(false);
      expect(
        shouldCacheResponse({ status: 200, type: "basic", hasSetCookie: true, contentType: "application/javascript", pathname: "/assets/a.js" })
      ).toBe(false);
      expect(
        shouldCacheResponse({ status: 200, type: "basic", contentType: "application/javascript", pathname: "/assets/index-123.js" })
      ).toBe(true);
    });

    it("executes real public/sw.js: bypasses /api/*, Firestore, mutations; never caches /dashboard?tab=performance; serves /offline.html when offline", async () => {
      const harness = createServiceWorkerHarness({
        initialCaches: {
          "finops-static-shell-old-v0": { "/icons/old.png": "stale" },
        },
      });

      // 1. Install precaches static shell ONLY and does NOT call skipWaiting() silently
      await harness.dispatchLifecycle("install");
      expect(harness.getSkipWaitingCount()).toBe(0);

      // 2. Activate purges obsolete cache buckets and claims clients
      await harness.dispatchLifecycle("activate");
      expect(harness.getClientsClaimCount()).toBe(1);
      expect(harness.cacheStore.has("finops-static-shell-old-v0")).toBe(false);

      const activeCacheName = Array.from(harness.cacheStore.keys())[0];
      expect(activeCacheName).toContain("finops-static-shell-");
      const activeBucket = harness.cacheStore.get(activeCacheName)!;
      expect(activeBucket.has("/offline.html")).toBe(true);
      expect(activeBucket.has("/manifest.webmanifest")).toBe(true);

      // 3. API, Firestore, Firebase Auth, and POST mutations are completely bypassed (not intercepted)
      const bypassedRequests = [
        new harness.FakeRequest("/api/transfers/internal", { method: "GET" }),
        new harness.FakeRequest("/api/transfers/internal/t1/approve", { method: "POST" }),
        new harness.FakeRequest("https://firestore.googleapis.com/v1/projects/finops/databases/db/documents", { method: "GET" }),
        new harness.FakeRequest("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword", { method: "POST" }),
        new harness.FakeRequest("/assets/app.js", { method: "GET", headers: { authorization: "Bearer token" } }),
      ];

      for (const req of bypassedRequests) {
        const res = await harness.dispatchFetch(req);
        expect(res.intercepted).toBe(false);
      }

      // 4. Online navigation to /dashboard?tab=performance hits live network and NEVER stores HTML in cache
      const navOnline = await harness.dispatchFetch(
        new harness.FakeRequest("/dashboard?tab=performance", { method: "GET", mode: "navigate" })
      );
      expect(navOnline.intercepted).toBe(true);
      expect(activeBucket.has("/dashboard")).toBe(false);
      expect(activeBucket.has("/dashboard?tab=performance")).toBe(false);

      // 5. Offline navigation to /dashboard?tab=performance falls back to static /offline.html (zero user data)
      harness.fetchMock.mockRejectedValueOnce(new Error("NETWORK_OFFLINE"));
      const navOffline = await harness.dispatchFetch(
        new harness.FakeRequest("/dashboard?tab=performance", { method: "GET", mode: "navigate" })
      );
      expect(navOffline.intercepted).toBe(true);
      expect(await navOffline.response.text()).toContain("Hors ligne FINOPS");

      // 6. Static hashed /assets/* JS bundle is cached cleanly, while HTML fallback on missing asset is NOT cached
      const goodAsset = await harness.dispatchFetch(
        new harness.FakeRequest("/assets/index-hash123.js", { method: "GET" })
      );
      expect(goodAsset.intercepted).toBe(true);
      expect(activeBucket.has("/assets/index-hash123.js")).toBe(true);

      harness.fetchMock.mockResolvedValueOnce(
        new harness.FakeResponse("<html>SPA fallback</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      );
      await harness.dispatchFetch(new harness.FakeRequest("/assets/missing-chunk.js", { method: "GET" }));
      expect(activeBucket.has("/assets/missing-chunk.js")).toBe(false);

      // 7. Explicit FINOPS_SKIP_WAITING message triggers skipWaiting()
      await harness.dispatchLifecycle("message", { data: { type: "FINOPS_SKIP_WAITING" } });
      expect(harness.getSkipWaitingCount()).toBe(1);

      // 8. Logout cleanup purges any unexpected cache buckets
      harness.cacheStore.set("unexpected-user-cache", new Map([["/secret", "data"]]));
      await harness.dispatchLifecycle("message", { data: { type: "FINOPS_LOGOUT_CLEANUP" } });
      expect(harness.cacheStore.has("unexpected-user-cache")).toBe(false);
    });
  });

  describe("3. Service Worker Registration, Controlled Updates, Install Prompt, Offline & Reconnect", () => {
    function createFakeBrowserEnv(opts?: {
      standalone?: boolean;
      userAgent?: string;
      onLine?: boolean;
      hasController?: boolean;
    }) {
      const winListeners = new Map<string, Set<(e: any) => void>>();
      const swListeners = new Map<string, Set<(e: any) => void>>();
      const regListeners = new Map<string, Set<(e: any) => void>>();
      const waitingPostMessage = vi.fn();
      const activePostMessage = vi.fn();
      const updateSpy = vi.fn().mockResolvedValue(undefined);
      const reloadSpy = vi.fn();
      const onOnlineRestored = vi.fn();

      const fakeReg: any = {
        installing: null,
        waiting: null,
        active: { postMessage: activePostMessage },
        update: updateSpy,
        addEventListener: (type: string, cb: (e: any) => void) => {
          if (!regListeners.has(type)) regListeners.set(type, new Set());
          regListeners.get(type)!.add(cb);
        },
      };

      const registerSpy = vi.fn().mockResolvedValue(fakeReg);

      const fakeNav: any = {
        onLine: opts?.onLine ?? true,
        userAgent: opts?.userAgent ?? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0",
        serviceWorker: {
          controller: opts?.hasController ? { postMessage: activePostMessage } : null,
          register: registerSpy,
          addEventListener: (type: string, cb: (e: any) => void) => {
            if (!swListeners.has(type)) swListeners.set(type, new Set());
            swListeners.get(type)!.add(cb);
          },
          removeEventListener: (type: string, cb: (e: any) => void) => {
            swListeners.get(type)?.delete(cb);
          },
        },
      };

      const fakeWin: any = {
        matchMedia: (query: string) => ({
          matches: Boolean(opts?.standalone && query.includes("standalone")),
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
        addEventListener: (type: string, cb: (e: any) => void) => {
          if (!winListeners.has(type)) winListeners.set(type, new Set());
          winListeners.get(type)!.add(cb);
        },
        removeEventListener: (type: string, cb: (e: any) => void) => {
          winListeners.get(type)?.delete(cb);
        },
        dispatchEvent: vi.fn(),
        location: { reload: reloadSpy },
      };

      return {
        fakeWin,
        fakeNav,
        fakeReg,
        registerSpy,
        waitingPostMessage,
        activePostMessage,
        reloadSpy,
        onOnlineRestored,
        emitWin(type: string, event: any = {}) {
          winListeners.get(type)?.forEach((cb) => cb(event));
        },
        emitSw(type: string, event: any = {}) {
          swListeners.get(type)?.forEach((cb) => cb(event));
        },
        emitReg(type: string, event: any = {}) {
          regListeners.get(type)?.forEach((cb) => cb(event));
        },
      };
    }

    it("registers /sw.js with updateViaCache:'none', captures Chrome beforeinstallprompt, and hides install when accepted or standalone", async () => {
      const env = createFakeBrowserEnv({ standalone: false });
      const manager = createPwaManager({
        win: env.fakeWin,
        nav: env.fakeNav,
        reloadFn: env.reloadSpy,
      });

      manager.init();
      await Promise.resolve();

      expect(env.registerSpy).toHaveBeenCalledWith("/sw.js", {
        scope: "/",
        updateViaCache: "none",
      });
      expect(manager.getState().isInstallable).toBe(false);
      expect(manager.getState().isInstalled).toBe(false);

      const promptSpy = vi.fn().mockResolvedValue(undefined);
      const preventDefaultSpy = vi.fn();
      const bipEvent = {
        preventDefault: preventDefaultSpy,
        prompt: promptSpy,
        userChoice: Promise.resolve({ outcome: "accepted", platform: "web" }),
      } as unknown as BeforeInstallPromptEvent;

      env.emitWin("beforeinstallprompt", bipEvent);
      expect(preventDefaultSpy).toHaveBeenCalledTimes(1);
      expect(manager.getState().isInstallable).toBe(true);

      const outcome = await manager.promptInstall();
      expect(outcome).toBe("accepted");
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(manager.getState().isInstalled).toBe(true);
      expect(manager.getState().isInstallable).toBe(false);

      manager.destroy();

      // Standalone mode must never report installable
      const standaloneEnv = createFakeBrowserEnv({ standalone: true });
      const standaloneManager = createPwaManager({
        win: standaloneEnv.fakeWin,
        nav: standaloneEnv.fakeNav,
      });
      standaloneManager.init();
      expect(standaloneManager.getState().isInstalled).toBe(true);
      standaloneEnv.emitWin("beforeinstallprompt", bipEvent);
      expect(standaloneManager.getState().isInstallable).toBe(false);
      standaloneManager.destroy();
    });

    it("surfaces waiting SW update without auto-reloading, and reloads strictly ONCE only after explicit user confirmation", async () => {
      const env = createFakeBrowserEnv({ hasController: true });
      const manager = createPwaManager({
        win: env.fakeWin,
        nav: env.fakeNav,
        reloadFn: env.reloadSpy,
      });

      manager.init();
      await Promise.resolve();

      // Simulate new worker installing -> installed while active controller exists
      const installingListeners: Array<() => void> = [];
      env.fakeReg.installing = {
        state: "installing",
        addEventListener: (_: string, cb: () => void) => installingListeners.push(cb),
      };
      env.emitReg("updatefound");

      env.fakeReg.installing.state = "installed";
      env.fakeReg.waiting = { postMessage: env.waitingPostMessage };
      installingListeners.forEach((cb) => cb());

      expect(manager.getState().updateAvailable).toBe(true);
      expect(env.reloadSpy).not.toHaveBeenCalled();

      // Unexpected controllerchange before user confirmation must NEVER reload
      env.emitSw("controllerchange");
      expect(env.reloadSpy).not.toHaveBeenCalled();

      // User dismisses ("Plus tard") -> still no reload
      manager.dismissUpdate();
      expect(manager.getState().updateDismissed).toBe(true);
      expect(env.reloadSpy).not.toHaveBeenCalled();

      // User explicitly clicks "Mettre à jour"
      const applied = manager.applyUpdate();
      expect(applied).toBe(true);
      expect(env.waitingPostMessage).toHaveBeenCalledWith({ type: "FINOPS_SKIP_WAITING" });

      // controllerchange now reloads EXACTLY ONCE (zero reload loops even if fired twice)
      env.emitSw("controllerchange");
      env.emitSw("controllerchange");
      expect(env.reloadSpy).toHaveBeenCalledTimes(1);

      manager.destroy();
    });

    it("handles offline transition, failed retry probe, and clean API recovery on reconnect", async () => {
      const fetchMock = vi.fn();
      const env = createFakeBrowserEnv({ onLine: true });
      const manager = createPwaManager({
        win: env.fakeWin,
        nav: env.fakeNav,
        fetchFn: fetchMock as any,
        onOnlineRestored: env.onOnlineRestored,
      });

      manager.init();
      expect(manager.getState().isOnline).toBe(true);

      // Lose connection
      env.fakeNav.onLine = false;
      env.emitWin("offline");
      expect(manager.getState().isOnline).toBe(false);

      // Retry while still offline fails fast with explicit French message
      const failedOffline = await manager.retryConnection();
      expect(failedOffline).toBe(false);
      expect(manager.getState().lastReconnectError).toContain("Aucune connexion réseau");

      // Network interface back, but server unreachable -> stays offline with clear feedback
      env.fakeNav.onLine = true;
      fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
      const failedServer = await manager.retryConnection();
      expect(failedServer).toBe(false);
      expect(manager.getState().isOnline).toBe(false);
      expect(manager.getState().lastReconnectError).toContain("injoignable");

      // Server reachable again -> restores online state & invokes cache/API recovery callback
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });
      const restored = await manager.retryConnection();
      expect(restored).toBe(true);
      expect(manager.getState().isOnline).toBe(true);
      expect(manager.getState().lastReconnectError).toBeNull();
      expect(env.onOnlineRestored).toHaveBeenCalledTimes(1);
      expect(env.fakeWin.dispatchEvent).toHaveBeenCalled();

      // Logout sends defensive cleanup message to active worker
      manager.notifyLogout();
      expect(env.activePostMessage).toHaveBeenCalledWith({ type: "FINOPS_LOGOUT_CLEANUP" });

      manager.destroy();
    });
  });

  describe("4. UI Components & Auth Logout Integration", () => {
    const baseState: PwaState = {
      isInstallable: false,
      isInstalled: false,
      isIOS: false,
      updateAvailable: false,
      isApplyingUpdate: false,
      updateDismissed: false,
      isOnline: true,
      isCheckingConnection: false,
      lastReconnectError: null,
      swRegistered: true,
      swRegistrationError: null,
    };

    let mockPwaState: PwaState = { ...baseState };

    beforeEach(() => {
      mockPwaState = { ...baseState };
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("PwaInstallButton renders null when unsupported or already installed, and renders install CTA when Chrome reports installability", async () => {
      const pwaModule = await import("../../../pwa/pwaManager");
      const getStateSpy = vi.spyOn(pwaModule.pwaManager, "getState").mockImplementation(() => mockPwaState);
      const { PwaInstallButton } = await import("../../../components/pwa/PwaInstallButton");

      // Unsupported desktop browser -> null
      mockPwaState = { ...baseState, isInstallable: false, isInstalled: false, isIOS: false };
      expect(renderToStaticMarkup(React.createElement(PwaInstallButton))).toBe("");

      // Already installed standalone -> null even if flags toggled
      mockPwaState = { ...baseState, isInstallable: true, isInstalled: true, isIOS: false };
      expect(renderToStaticMarkup(React.createElement(PwaInstallButton))).toBe("");

      // Chrome installable -> visible button
      mockPwaState = { ...baseState, isInstallable: true, isInstalled: false, isIOS: false };
      const html = renderToStaticMarkup(React.createElement(PwaInstallButton, { variant: "topbar" }));
      expect(html).toContain("Installer FINOPS");
      expect(html).toContain('data-testid="pwa-install-button"');

      getStateSpy.mockRestore();
    });

    it("PwaRuntimeOverlay renders explicit offline screen when offline and non-blocking update banner when update is waiting", async () => {
      const pwaModule = await import("../../../pwa/pwaManager");
      const getStateSpy = vi.spyOn(pwaModule.pwaManager, "getState").mockImplementation(() => mockPwaState);
      const { PwaRuntimeOverlay } = await import("../../../components/pwa/PwaRuntimeOverlay");

      // Online & no update -> renders nothing
      mockPwaState = { ...baseState, isOnline: true, updateAvailable: false };
      expect(renderToStaticMarkup(React.createElement(PwaRuntimeOverlay))).toBe("");

      // Offline -> renders explicit blocking offline screen with Retry button and FINOPS security guarantee
      mockPwaState = { ...baseState, isOnline: false };
      const offlineHtml = renderToStaticMarkup(React.createElement(PwaRuntimeOverlay));
      expect(offlineHtml).toContain('data-testid="pwa-offline-screen"');
      expect(offlineHtml).toContain("Connexion Internet requise");
      expect(offlineHtml).toContain("Réessayer");
      expect(offlineHtml).toContain("exigent une connexion réelle au serveur");

      // Online + waiting update -> renders non-blocking update banner with "Mettre à jour" & "Plus tard"
      mockPwaState = { ...baseState, isOnline: true, updateAvailable: true, updateDismissed: false };
      const updateHtml = renderToStaticMarkup(React.createElement(PwaRuntimeOverlay));
      expect(updateHtml).toContain('data-testid="pwa-update-banner"');
      expect(updateHtml).toContain("Nouvelle version de FINOPS disponible");
      expect(updateHtml).toContain("Mettre à jour");
      expect(updateHtml).toContain("Plus tard");

      getStateSpy.mockRestore();
    });

    it("verifies useAuth.tsx clears all caches and notifies Service Worker on logout", () => {
      const authSrc = fs.readFileSync(path.join(ROOT, "src/hooks/useAuth.tsx"), "utf8");
      expect(authSrc).toContain("CacheInvalidationService.sweepLocal(undefined, false)");
      expect(authSrc).toContain("CashManagementRepository.invalidateCashCache()");
      expect(authSrc).toContain("pwaManager.notifyLogout()");

      // Verify Firebase Firestore remains memory-only (no persistent IndexedDB leak across users)
      const firebaseSrc = fs.readFileSync(path.join(ROOT, "src/lib/firebase.ts"), "utf8");
      expect(firebaseSrc).toContain("memoryLocalCache()");
      expect(firebaseSrc).toContain("browserSessionPersistence");
    });
  });
});
