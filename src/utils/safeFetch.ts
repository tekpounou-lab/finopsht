import { CSRFService } from "../services/security/CSRFService";
import { auth } from "../lib/firebase";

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
    headers["X-CSRF-Token"] = CSRFService.getCsrfToken();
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
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60000); // Increased to 60s for heavy analysis tasks
    
    response = await fetch(url, {
      ...options,
      credentials: options?.credentials ?? "include",
      headers,
      signal: controller.signal
    });
    
    clearTimeout(timeoutId);
  } catch (netErr: any) {
    const errorMsg = netErr?.message || String(netErr);
    console.warn(`[safeFetchJson] Network connection issue for ${url}:`, errorMsg);
    
    if (netErr.name === 'AbortError') {
       throw new Error(`Erreur réseau (${url}) : Délai d'attente dépassé (Timeout)`);
    }
    
    throw new Error(`Erreur réseau (${url}) : ${errorMsg.includes("Failed to fetch") ? "Serveur momentanément indisponible ou problème de connexion" : errorMsg}`);
  }

  // Read rotated CSRF token from response headers if server issued a new one
  const newCsrfHeader = response.headers.get("x-csrf-token");
  if (newCsrfHeader) {
    CSRFService.setCsrfToken(newCsrfHeader);
  }

  const text = await response.text();
  const trimmed = text.trim();

  if (!response.ok) {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsedErr = JSON.parse(trimmed);
        const errCode = typeof parsedErr?.error === "string" ? parsedErr.error.trim() : "";
        const errMsg = typeof parsedErr?.message === "string" ? parsedErr.message.trim() : "";
        const combined =
          errCode && errMsg && errCode !== errMsg
            ? `${errCode}: ${errMsg}`
            : errMsg || errCode || `HTTP ${response.status}`;
        throw new Error(combined);
      } catch (e: any) {
        if (e.message && !e.message.startsWith("HTTP")) throw e;
      }
    }
    if (trimmed.startsWith("<")) {
      const lowerHtml = trimmed.toLowerCase();
      if (response.status === 403 || lowerHtml.includes("<title>403 forbidden</title>")) {
        throw new Error(
          `HTTP 403 (${url}) : Requête refusée par le serveur (badge inactif, droits insuffisants ou contrôle de sécurité).`
        );
      }
      if (lowerHtml.includes("<title>starting server...</title>")) {
        throw new Error(
          `HTTP ${response.status} (${url}) : Service backend momentanément indisponible ou non authentifié sur Firestore Admin dans cet environnement d'aperçu.`
        );
      }
    }
    throw new Error(`HTTP ${response.status}: ${trimmed.slice(0, 200)}`);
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
      throw new Error(
        `Backend API momentanément indisponible (503 intercepté par le proxy d'aperçu sur ${url}). Dans l'aperçu AI Studio sans identifiants Firebase Admin (WIF Vercel), les routes protégées Admin SDK ne peuvent pas vérifier Firestore ; testez cette route sur l'environnement Vercel configuré avec WIF.`
      );
    }
    const isPreviewCookieRedirect =
      response.redirected &&
      (finalPath.includes("__cookie_check") ||
        finalPath.includes("login") ||
        finalPath.includes("auth"));
    if (isPreviewCookieRedirect) {
      throw new Error(
        `Session d'aperçu expirée ou redirigée (${url} -> ${finalPath}). Rechargez la page pour réauthentifier la session puis réessayez.`
      );
    }
    throw new Error(
      `Expected JSON response from ${url}, but received HTML${finalPath ? ` (${finalPath})` : ""}. Vérifiez que l'application est servie avec le backend API (/api/*) et rechargez la page.`
    );
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch (err: any) {
    throw new Error(`Failed to parse JSON response from ${url}: ${err?.message || err}`);
  }
}
