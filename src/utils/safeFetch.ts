import { CSRFService } from "../services/security/CSRFService";
import { auth } from "../lib/firebase";

export type ClientApiErrorCategory =
  | "PREVIEW_PROXY_503"
  | "NETWORK_ERROR"
  | "CREDENTIALS_UNAVAILABLE"
  | "FIREBASE_ADMIN_INIT_ERROR"
  | "WIF_FAILURE"
  | "PERMISSION_DENIED"
  | "RESOURCE_EXHAUSTED"
  | "BUSINESS_ERROR"
  | "HTTP_ERROR";

export class SafeFetchError extends Error {
  public readonly status?: number;
  public readonly code?: string;
  public readonly category: ClientApiErrorCategory;
  public readonly isPreviewProxy503: boolean;

  constructor(
    message: string,
    meta: {
      status?: number;
      code?: string;
      category: ClientApiErrorCategory;
      isPreviewProxy503?: boolean;
    }
  ) {
    super(message);
    this.name = "SafeFetchError";
    this.status = meta.status;
    this.code = meta.code;
    this.category = meta.category;
    this.isPreviewProxy503 = Boolean(meta.isPreviewProxy503);
  }
}

const VALID_CATEGORIES = new Set<ClientApiErrorCategory>([
  "PREVIEW_PROXY_503",
  "NETWORK_ERROR",
  "CREDENTIALS_UNAVAILABLE",
  "FIREBASE_ADMIN_INIT_ERROR",
  "WIF_FAILURE",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "BUSINESS_ERROR",
  "HTTP_ERROR"
]);

function inferClientErrorCategory(
  status: number,
  code: string,
  explicitCategory?: unknown
): ClientApiErrorCategory {
  if (typeof explicitCategory === "string" && VALID_CATEGORIES.has(explicitCategory as ClientApiErrorCategory)) {
    return explicitCategory as ClientApiErrorCategory;
  }
  const upper = code.toUpperCase();
  if (upper === "PREVIEW_PROXY_503") return "PREVIEW_PROXY_503";
  if (upper.includes("WIF")) return "WIF_FAILURE";
  if (
    upper === "FIREBASE_ADMIN_CREDENTIALS_UNAVAILABLE" ||
    upper === "FIREBASE_ADMIN_INCOMPLETE_ENV" ||
    upper === "FIREBASE_ADMIN_NOT_CONFIGURED"
  ) {
    return "CREDENTIALS_UNAVAILABLE";
  }
  if (
    upper.startsWith("FIREBASE_ADMIN_") ||
    upper === "ADC_INITIALIZATION_FAILED" ||
    upper === "FIRESTORE_DATABASE_ID_REQUIRED"
  ) {
    return "FIREBASE_ADMIN_INIT_ERROR";
  }
  if (upper === "FIRESTORE_PERMISSION_DENIED") return "PERMISSION_DENIED";
  if (upper === "FIRESTORE_QUOTA_EXCEEDED" || upper === "RESOURCE_EXHAUSTED" || status === 429) {
    return "RESOURCE_EXHAUSTED";
  }
  if (upper === "NETWORK_UNAVAILABLE" || upper === "NETWORK_TIMEOUT" || upper === "REQUEST_ABORTED") return "NETWORK_ERROR";
  if (status >= 400 && status < 500) return "BUSINESS_ERROR";
  return "HTTP_ERROR";
}

/**
 * Enterprise Safe Fetch JSON Utility
 * Enforces:
 * 1. Automatic injection of Anti-CSRF tokens for state-changing requests (POST, PUT, PATCH, DELETE).
 * 2. Injection of Firebase Auth ID token if currentUser exists.
 * 3. Injection of client session tracking headers.
 * 4. Safe parsing to prevent "Unexpected token '<'..." HTML SPA fallback parse errors.
 */
export async function safeFetchJson<T = any>(url: string, options?: RequestInit): Promise<T> {
  const method = (options?.method || "GET").toUpperCase();
  const isStateChanging = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";

  const headers: Record<string, string> = {
    "Accept": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    "X-Client-Session-Id": CSRFService.getSessionId(),
    ...(options?.headers as Record<string, string> || {})
  };

  if (isStateChanging) {
    const csrfToken = await CSRFService.ensureCsrfToken();
    if (csrfToken) {
      headers["X-CSRF-Token"] = csrfToken;
    }
    if (!headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
  }

  // Attach Firebase Auth bearer token if user is signed in
  try {
    if (auth.currentUser) {
      const idToken = await auth.currentUser.getIdToken();
      if (idToken) {
        headers["Authorization"] = `Bearer ${idToken}`;
      }
    }
  } catch {}

  let response: Response;
  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;
  const externalSignal = options?.signal;
  const createAbortReason = (reasonCode: string): Error => {
    try {
      return new DOMException(reasonCode, "AbortError");
    } catch {
      const err = new Error(reasonCode);
      err.name = "AbortError";
      return err;
    }
  };
  const onExternalAbort = () => {
    abortedByCaller = true;
    controller.abort(externalSignal?.reason || createAbortReason("REQUEST_ABORTED"));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new SafeFetchError(`Requête annulée (${url})`, {
        code: "REQUEST_ABORTED",
        category: "NETWORK_ERROR"
      });
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort(createAbortReason("REQUEST_TIMEOUT"));
  }, 60000); // Increased to 60s for heavy analysis tasks

  try {
    response = await fetch(url, {
      ...options,
      credentials: options?.credentials ?? "include",
      headers,
      signal: controller.signal
    });
  } catch (netErr: any) {
    const errorMsg = netErr?.message || String(netErr);
    const signalReasonText = String(controller.signal.reason?.message || controller.signal.reason || "");
    const isTimeout =
      timedOut ||
      signalReasonText === "REQUEST_TIMEOUT" ||
      errorMsg === "REQUEST_TIMEOUT";
    const isCallerAbort =
      !isTimeout && (abortedByCaller || netErr?.name === "AbortError");

    console.warn(`[safeFetchJson] Network connection issue for ${url}:`, errorMsg);

    if (isTimeout) {
      throw new SafeFetchError(`Erreur réseau (${url}) : Délai d'attente dépassé (Timeout)`, {
        code: "NETWORK_TIMEOUT",
        category: "NETWORK_ERROR"
      });
    }

    if (isCallerAbort) {
      throw new SafeFetchError(`Requête annulée (${url})`, {
        code: "REQUEST_ABORTED",
        category: "NETWORK_ERROR"
      });
    }

    throw new SafeFetchError(
      `Erreur réseau (${url}) : ${errorMsg.includes("Failed to fetch") ? "Serveur momentanément indisponible ou problème de connexion" : errorMsg}`,
      {
        code: "NETWORK_UNAVAILABLE",
        category: "NETWORK_ERROR"
      }
    );
  } finally {
    clearTimeout(timeoutId);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  // Read server-provided CSRF token from response headers if present
  const newCsrfHeader = response.headers.get("x-csrf-token");
  if (newCsrfHeader) {
    CSRFService.setCsrfToken(newCsrfHeader);
  }

  // Single safe retry if and only if server explicitly rejected an expired CSRF token before handler execution.
  if (isStateChanging && response.status === 403 && !(options as any)?.__csrfRetried) {
    const clonedText = await response.clone().text().catch(() => "");
    if (clonedText.includes("CSRF_TOKEN_EXPIRED")) {
      const refreshed = await CSRFService.ensureCsrfToken({ forceRefresh: true });
      if (refreshed) {
        return safeFetchJson<T>(url, {
          ...options,
          headers: {
            ...(options?.headers as Record<string, string> || {}),
            "X-CSRF-Token": refreshed
          },
          __csrfRetried: true
        } as RequestInit);
      }
    }
  }

  const text = await response.text();
  const trimmed = text.trim();

  if (!response.ok) {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      let parsedErr: any = null;
      try {
        parsedErr = JSON.parse(trimmed);
      } catch {
        parsedErr = null;
      }
      if (parsedErr && typeof parsedErr === "object") {
        const errError = typeof parsedErr?.error === "string" ? parsedErr.error.trim() : "";
        const errCodeField = typeof parsedErr?.code === "string" ? parsedErr.code.trim() : "";
        const displayCode = errError || errCodeField;
        const resolvedCode = errCodeField || errError || `HTTP_${response.status}`;
        const errMsg = typeof parsedErr?.message === "string" ? parsedErr.message.trim() : "";
        const combined =
          displayCode && errMsg && displayCode !== errMsg
            ? `${displayCode}: ${errMsg}`
            : errMsg || displayCode || `HTTP ${response.status}`;
        throw new SafeFetchError(combined, {
          status: response.status,
          code: resolvedCode,
          category: inferClientErrorCategory(response.status, resolvedCode, parsedErr?.category)
        });
      }
    }
    if (trimmed.startsWith("<")) {
      const lowerHtml = trimmed.toLowerCase();
      if (response.status === 403 || lowerHtml.includes("<title>403 forbidden</title>")) {
        throw new SafeFetchError(
          `HTTP 403 (${url}) : Requête refusée par le serveur (badge inactif, droits insuffisants ou contrôle de sécurité).`,
          {
            status: 403,
            code: "FORBIDDEN",
            category: "PERMISSION_DENIED"
          }
        );
      }
      if (lowerHtml.includes("<title>starting server...</title>")) {
        throw new SafeFetchError(
          `HTTP ${response.status} (${url}) : Service backend momentanément indisponible (503 intercepté par le proxy d'aperçu) ou non authentifié sur Firestore Admin dans cet environnement d'aperçu.`,
          {
            status: response.status || 503,
            code: "PREVIEW_PROXY_503",
            category: "PREVIEW_PROXY_503",
            isPreviewProxy503: true
          }
        );
      }
    }
    throw new SafeFetchError(`HTTP ${response.status}: ${trimmed.slice(0, 200)}`, {
      status: response.status,
      code: `HTTP_${response.status}`,
      category: inferClientErrorCategory(response.status, `HTTP_${response.status}`)
    });
  }

  if (trimmed.startsWith("<")) {
    const lowerHtml = trimmed.toLowerCase();
    let finalPath = "";
    try {
      if (response.url) {
        const parsed = new URL(response.url);
        finalPath = parsed.pathname;
      }
    } catch {
      finalPath = "";
    }
    if (lowerHtml.includes("<title>starting server...</title>")) {
      throw new SafeFetchError(
        `Backend API momentanément indisponible (503 intercepté par le proxy d'aperçu sur ${url}). Dans l'aperçu AI Studio sans identifiants Firebase Admin (WIF Vercel), les routes protégées Admin SDK ne peuvent pas vérifier Firestore ; testez cette route sur l'environnement Vercel configuré avec WIF.`,
        {
          status: 503,
          code: "PREVIEW_PROXY_503",
          category: "PREVIEW_PROXY_503",
          isPreviewProxy503: true
        }
      );
    }
    const isPreviewCookieRedirect =
      response.redirected &&
      (finalPath.includes("__cookie_check") ||
        finalPath.includes("login") ||
        finalPath.includes("auth"));
    if (isPreviewCookieRedirect) {
      throw new SafeFetchError(
        `Session d'aperçu expirée ou redirigée (${url} -> ${finalPath}). Rechargez la page pour réauthentifier la session puis réessayez.`,
        {
          status: 401,
          code: "PREVIEW_SESSION_REDIRECT",
          category: "HTTP_ERROR"
        }
      );
    }
    throw new SafeFetchError(
      `Expected JSON response from ${url}, but received HTML${finalPath ? ` (${finalPath})` : ""}. Vérifiez que l'application est servie avec le backend API (/api/*) et rechargez la page.`,
      {
        status: response.status,
        code: "NON_JSON_HTML_RESPONSE",
        category: "HTTP_ERROR"
      }
    );
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch (err: any) {
    throw new Error(`Failed to parse JSON response from ${url}: ${err?.message || err}`);
  }
}
