/**
 * FINOPS ERP — Safe Internal Invitation Redirect Helper
 *
 * Preserves `/accept-invitation?token=...` across unauthenticated login redirects
 * while strictly blocking external URLs and open-redirect payloads.
 * NEVER logs plaintext invitation tokens.
 */

export const PENDING_INVITE_RETURN_KEY = "finops_pending_invite_return";
const ALLOWED_INVITE_PATHS = new Set(["/accept-invitation", "/invitation-pending"]);
const SAFE_TOKEN_REGEX = /^[A-Za-z0-9_-]{1,200}$/;
const DUMMY_ORIGIN = "https://finops.local";

/**
 * Validates that a candidate path is strictly an internal invitation route
 * with at most a safe `token` query parameter. Returns a normalized relative URL
 * (`/accept-invitation?token=...`) or `null` if invalid or potentially unsafe.
 */
export function validateSafeInternalInviteReturn(rawPath: unknown): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  // Block protocol-relative URLs, explicit schemes, backslashes, and control chars
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\r\n\t]/.test(trimmed) ||
    trimmed.includes("@")
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, DUMMY_ORIGIN);
  } catch {
    return null;
  }

  // Ensure origin did not change (defends against parser edge cases / open redirects)
  if (parsed.origin !== DUMMY_ORIGIN) {
    return null;
  }

  if (!ALLOWED_INVITE_PATHS.has(parsed.pathname)) {
    return null;
  }

  const rawToken = parsed.searchParams.get("token");
  if (rawToken !== null) {
    const cleanToken = rawToken.trim();
    if (!cleanToken || !SAFE_TOKEN_REGEX.test(cleanToken)) {
      return null;
    }
    return `${parsed.pathname}?token=${encodeURIComponent(cleanToken)}`;
  }

  return null;
}

export function savePendingInviteReturn(pathname: string, search = ""): string | null {
  const safePath = validateSafeInternalInviteReturn(`${pathname}${search || ""}`);
  if (!safePath) return null;
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.setItem(PENDING_INVITE_RETURN_KEY, safePath);
    }
  } catch {
    // Non-fatal if storage is blocked
  }
  return safePath;
}

export function readPendingInviteReturn(): string | null {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return null;
    const raw = window.sessionStorage.getItem(PENDING_INVITE_RETURN_KEY);
    if (!raw) return null;
    const safePath = validateSafeInternalInviteReturn(raw);
    if (!safePath) {
      window.sessionStorage.removeItem(PENDING_INVITE_RETURN_KEY);
      return null;
    }
    return safePath;
  } catch {
    return null;
  }
}

export function clearPendingInviteReturn(): void {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.removeItem(PENDING_INVITE_RETURN_KEY);
    }
  } catch {
    // Non-fatal
  }
}

export function consumePendingInviteReturn(): string | null {
  const safePath = readPendingInviteReturn();
  clearPendingInviteReturn();
  return safePath;
}
