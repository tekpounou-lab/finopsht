/**
 * FINOPS ERP — Progressive Web App Runtime Manager
 *
 * Manages:
 * - Service Worker registration (/sw.js, scope: "/", updateViaCache: "none")
 * - Controlled update lifecycle (no silent reloads, no reload loops)
 * - Chrome beforeinstallprompt capture & standalone detection
 * - Real connectivity probing & clean API recovery on reconnect
 * - Defensive logout cleanup signaling to the active Service Worker
 */

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface PwaState {
  isInstallable: boolean;
  isInstalled: boolean;
  isIOS: boolean;
  updateAvailable: boolean;
  isApplyingUpdate: boolean;
  updateDismissed: boolean;
  isOnline: boolean;
  isCheckingConnection: boolean;
  lastReconnectError: string | null;
  swRegistered: boolean;
  swRegistrationError: string | null;
}

export interface PwaManagerEnv {
  win?: Window;
  nav?: Navigator;
  fetchFn?: typeof fetch;
  reloadFn?: () => void;
  onOnlineRestored?: () => void;
  swUrl?: string;
}

type Listener = (state: PwaState) => void;

function detectStandalone(win?: Window, nav?: Navigator): boolean {
  if (!win) return false;
  const mediaMatch =
    typeof win.matchMedia === "function" &&
    (win.matchMedia("(display-mode: standalone)").matches ||
      win.matchMedia("(display-mode: window-controls-overlay)").matches);
  const iosStandalone = Boolean((nav as unknown as { standalone?: boolean })?.standalone === true);
  return mediaMatch || iosStandalone;
}

function detectIOSSafari(nav?: Navigator): boolean {
  if (!nav || typeof nav.userAgent !== "string") return false;
  const ua = nav.userAgent;
  const isIOS = /iPhone|iPad|iPod/i.test(ua);
  const isNonSafariIOS = /CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
  return isIOS && !isNonSafariIOS;
}

export function createPwaManager(env: PwaManagerEnv = {}) {
  const getWin = () => env.win ?? (typeof window !== "undefined" ? window : undefined);
  const getNav = () => env.nav ?? (typeof navigator !== "undefined" ? navigator : undefined);
  const getFetch = () => env.fetchFn ?? (typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined);
  const swUrl = env.swUrl ?? "/sw.js";

  let initialized = false;
  let deferredPrompt: BeforeInstallPromptEvent | null = null;
  let registration: ServiceWorkerRegistration | null = null;
  let userRequestedUpdate = false;
  let hasReloadedForUpdate = false;
  let onOnlineRestoredCallback: (() => void) | undefined = env.onOnlineRestored;

  const listeners = new Set<Listener>();
  const cleanups: Array<() => void> = [];

  const initialWin = getWin();
  const initialNav = getNav();

  let state: PwaState = {
    isInstallable: false,
    isInstalled: detectStandalone(initialWin, initialNav),
    isIOS: detectIOSSafari(initialNav),
    updateAvailable: false,
    isApplyingUpdate: false,
    updateDismissed: false,
    isOnline: typeof initialNav?.onLine === "boolean" ? initialNav.onLine : true,
    isCheckingConnection: false,
    lastReconnectError: null,
    swRegistered: false,
    swRegistrationError: null,
  };

  function emit() {
    const snapshot = { ...state };
    listeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors
      }
    });
  }

  function setState(patch: Partial<PwaState>) {
    let changed = false;
    for (const key of Object.keys(patch) as Array<keyof PwaState>) {
      if (state[key] !== patch[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    state = { ...state, ...patch };
    emit();
  }

  function triggerControlledReload() {
    if (hasReloadedForUpdate) return;
    hasReloadedForUpdate = true;
    if (env.reloadFn) {
      env.reloadFn();
      return;
    }
    const win = getWin();
    if (win && win.location && typeof win.location.reload === "function") {
      win.location.reload();
    }
  }

  function bindRegistrationListeners(reg: ServiceWorkerRegistration) {
    registration = reg;
    const nav = getNav();

    // If a new SW is already waiting when the page opens, offer update without forcing reload
    if (reg.waiting && nav?.serviceWorker?.controller) {
      setState({ updateAvailable: true, updateDismissed: false });
    }

    const handleUpdateFound = () => {
      const installing = reg.installing;
      if (!installing) return;

      const handleStateChange = () => {
        if (installing.state === "installed") {
          // Only mark update available when an active controller ALREADY exists
          // (first-time installation should activate silently without prompting to reload)
          if (nav?.serviceWorker?.controller) {
            setState({ updateAvailable: true, updateDismissed: false });
          }
        }
      };

      installing.addEventListener("statechange", handleStateChange);
    };

    reg.addEventListener("updatefound", handleUpdateFound);
  }

  async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
    const nav = getNav();
    if (!nav || !("serviceWorker" in nav) || !nav.serviceWorker) {
      return null;
    }

    try {
      const reg = await nav.serviceWorker.register(swUrl, {
        scope: "/",
        updateViaCache: "none",
      });
      setState({ swRegistered: true, swRegistrationError: null });
      bindRegistrationListeners(reg);
      return reg;
    } catch (err: any) {
      const msg = err?.message || String(err);
      setState({ swRegistered: false, swRegistrationError: msg });
      return null;
    }
  }

  async function verifyConnectivityAndRestore(): Promise<boolean> {
    const fetchFn = getFetch();
    const nav = getNav();

    // Fail fast if browser explicitly reports offline
    if (nav && nav.onLine === false) {
      setState({
        isOnline: false,
        isCheckingConnection: false,
        lastReconnectError: "Aucune connexion réseau détectée sur cet appareil.",
      });
      return false;
    }

    if (!fetchFn) {
      setState({ isOnline: true, isCheckingConnection: false, lastReconnectError: null });
      return true;
    }

    setState({ isCheckingConnection: true, lastReconnectError: null });
    try {
      const response = await fetchFn(`/manifest.webmanifest?ping=${Date.now()}`, {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) {
        throw new Error(`HTTP_${response.status}`);
      }

      const wasOffline = !state.isOnline;
      setState({
        isOnline: true,
        isCheckingConnection: false,
        lastReconnectError: null,
      });

      if (wasOffline) {
        if (onOnlineRestoredCallback) {
          try {
            onOnlineRestoredCallback();
          } catch {
            // Keep reconnect path resilient
          }
        }
        const win = getWin();
        if (win && typeof win.dispatchEvent === "function" && typeof CustomEvent !== "undefined") {
          win.dispatchEvent(new CustomEvent("finops:network-restored", { detail: { timestamp: Date.now() } }));
        }
        // Check for SW updates quietly upon reconnecting
        if (registration && typeof registration.update === "function") {
          registration.update().catch(() => {});
        }
      }

      return true;
    } catch {
      setState({
        isOnline: false,
        isCheckingConnection: false,
        lastReconnectError: "Serveur FINOPS injoignable. Vérifiez votre connexion Internet et réessayez.",
      });
      return false;
    }
  }

  function init(options?: { onOnlineRestored?: () => void; registerSw?: boolean }) {
    if (options?.onOnlineRestored) {
      onOnlineRestoredCallback = options.onOnlineRestored;
    }
    if (initialized) return;
    initialized = true;

    const win = getWin();
    const nav = getNav();
    if (!win) return;

    setState({
      isInstalled: detectStandalone(win, nav),
      isIOS: detectIOSSafari(nav),
      isOnline: typeof nav?.onLine === "boolean" ? nav.onLine : true,
    });

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      deferredPrompt = event as BeforeInstallPromptEvent;
      if (!state.isInstalled) {
        setState({ isInstallable: true });
      }
    };

    const handleAppInstalled = () => {
      deferredPrompt = null;
      setState({ isInstalled: true, isInstallable: false });
    };

    const handleOffline = () => {
      setState({
        isOnline: false,
        isCheckingConnection: false,
        lastReconnectError: null,
      });
    };

    const handleOnline = () => {
      void verifyConnectivityAndRestore();
    };

    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        if (registration && typeof registration.update === "function" && state.isOnline) {
          registration.update().catch(() => {});
        }
      }
    };

    win.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    win.addEventListener("appinstalled", handleAppInstalled);
    win.addEventListener("offline", handleOffline);
    win.addEventListener("online", handleOnline);
    cleanups.push(() => {
      win.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      win.removeEventListener("appinstalled", handleAppInstalled);
      win.removeEventListener("offline", handleOffline);
      win.removeEventListener("online", handleOnline);
    });

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
      cleanups.push(() => document.removeEventListener("visibilitychange", handleVisibilityChange));
    }

    if (typeof win.matchMedia === "function") {
      const mql = win.matchMedia("(display-mode: standalone)");
      const handleDisplayModeChange = (e: MediaQueryListEvent) => {
        if (e.matches) {
          deferredPrompt = null;
          setState({ isInstalled: true, isInstallable: false });
        }
      };
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", handleDisplayModeChange);
        cleanups.push(() => mql.removeEventListener("change", handleDisplayModeChange));
      }
    }

    if (nav && "serviceWorker" in nav && nav.serviceWorker) {
      const handleControllerChange = () => {
        // CRITICAL: Never auto-reload unless the user explicitly clicked "Mettre à jour"
        // and guard strictly against reload loops.
        if (userRequestedUpdate && !hasReloadedForUpdate) {
          triggerControlledReload();
        }
      };
      nav.serviceWorker.addEventListener("controllerchange", handleControllerChange);
      cleanups.push(() => nav.serviceWorker.removeEventListener("controllerchange", handleControllerChange));

      if (options?.registerSw !== false) {
        void registerServiceWorker();
      }
    }
  }

  async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
    if (!deferredPrompt || state.isInstalled) {
      return "unavailable";
    }
    const promptEvent = deferredPrompt;
    deferredPrompt = null;
    setState({ isInstallable: false });

    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice?.outcome === "accepted") {
        setState({ isInstalled: true, isInstallable: false });
        return "accepted";
      }
      return "dismissed";
    } catch {
      return "dismissed";
    }
  }

  function applyUpdate(): boolean {
    if (!registration?.waiting) {
      return false;
    }
    userRequestedUpdate = true;
    setState({ isApplyingUpdate: true });
    registration.waiting.postMessage({ type: "FINOPS_SKIP_WAITING" });
    return true;
  }

  function dismissUpdate() {
    setState({ updateDismissed: true });
  }

  function notifyLogout() {
    const nav = getNav();
    const targetWorker = registration?.active || nav?.serviceWorker?.controller;
    if (targetWorker && typeof targetWorker.postMessage === "function") {
      try {
        targetWorker.postMessage({ type: "FINOPS_LOGOUT_CLEANUP" });
      } catch {
        // Non-fatal
      }
    }
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getState(): PwaState {
    return { ...state };
  }

  function destroy() {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      fn?.();
    }
    listeners.clear();
    initialized = false;
  }

  return {
    init,
    registerServiceWorker,
    promptInstall,
    applyUpdate,
    dismissUpdate,
    retryConnection: verifyConnectivityAndRestore,
    notifyLogout,
    subscribe,
    getState,
    destroy,
  };
}

export const pwaManager = createPwaManager();
