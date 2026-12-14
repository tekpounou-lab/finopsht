import { AsyncLocalStorage } from "node:async_hooks";

const vercelOidcTokenStorage = new AsyncLocalStorage<string>();

/**
 * Extracts a Vercel OIDC token from incoming HTTP headers (`x-vercel-oidc-token`).
 */
export function extractVercelOidcTokenFromHeaders(
  headers: Record<string, unknown> | undefined | null
): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const raw =
    (headers as Record<string, unknown>)["x-vercel-oidc-token"] ??
    (headers as Record<string, unknown>)["X-Vercel-Oidc-Token"];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  return trimmed || undefined;
}

/**
 * Returns the request-scoped Vercel OIDC token stored in AsyncLocalStorage, if any.
 */
export function getRequestScopedVercelOidcToken(): string | undefined {
  const token = vercelOidcTokenStorage.getStore();
  return typeof token === "string" && token.trim() ? token.trim() : undefined;
}

/**
 * Runs a function inside a request-scoped AsyncLocalStorage context carrying
 * the incoming `x-vercel-oidc-token` header so async Express/Vercel handlers
 * never lose OIDC token access across Promise/stream boundaries.
 */
export function runWithVercelOidcToken<T>(
  tokenOrReq: string | { headers?: Record<string, unknown> } | null | undefined,
  fn: () => T
): T {
  const token =
    typeof tokenOrReq === "string"
      ? tokenOrReq.trim() || undefined
      : extractVercelOidcTokenFromHeaders(tokenOrReq?.headers);
  if (!token) {
    return fn();
  }
  return vercelOidcTokenStorage.run(token, fn);
}
