import crypto from "crypto";
import { parseCookieHeader } from "./UniqueSessionService";

/**
 * FINOPS ERP — GATE SECURITY-02 / SECURITY-02B: HTTP Security Policy Helpers (F1, F3, F6)
 *
 * - F1: Exact-hostname CORS allowlist (never substring `.includes()`, never shared `.run.app`
 *       or `.ai.studio` suffixes, never permissive fallback).
 * - F3: Server-verified HMAC-SHA256 double-submit CSRF tokens (`v2`) with explicit `iat`/`exp`,
 *       dedicated `CSRF_HMAC_SECRET` (no silent fallback to `FORENSIC_HMAC_SECRET_V2`, no ephemeral
 *       secret in Production/Preview), stable reuse (no per-mutation rotation race), and strict
 *       Origin / Fetch Metadata (`Sec-Fetch-Site`) enforcement.
 * - F6: Strict `x-client-session-id` sanitization preventing cookie-parameter or CRLF injection.
 */

export const CSRF_COOKIE_NAME = "finops_csrf";
export const CSRF_COOKIE_MAX_AGE_SECONDS = 12 * 60 * 60; // 12h
export const CSRF_RENEW_THRESHOLD_SECONDS = 30 * 60; // Proactively renew when <30m remain
export const CSRF_CLOCK_SKEW_SECONDS = 60;
export const CLIENT_SESSION_ID_REGEX = /^[A-Za-z0-9_-]{8,80}$/;

const VERCEL_PROJECT_PREVIEW_HOST_RE =
  /^finopsht-[a-z0-9-]+-tekpounou-labs-projects\.vercel\.app$/;

const EXACT_ALLOWED_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "finopsht.vercel.app",
  "finopsht-tekpounou-labs-projects.vercel.app",
  "finopsht-git-main-tekpounou-labs-projects.vercel.app",
  "finopsht.web.app",
  "finopsht.firebaseapp.com",
  "finopsht-preview.web.app",
  "finopsht-preview.firebaseapp.com"
]);

function splitConfiguredList(raw?: string): string[] {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Strictly validates an HTTP `Origin` header against an exact hostname allowlist.
 * - Undefined/empty origin returns `true` (non-browser server-to-server / curl).
 * - Explicit origins must be valid `http:` or `https:` URLs matching:
 *   - exact entries in `CORS_ALLOWED_ORIGINS` / `APP_URL` / `ALLOWED_TENANT_DOMAINS`,
 *   - loopback (`localhost`, `127.0.0.1`, `::1`),
 *   - exact FINOPS hostnames, or
 *   - this project's anchored Vercel Preview pattern (`finopsht-*-tekpounou-labs-projects.vercel.app`).
 * - Shared platform suffixes (`*.run.app`, `*.ai.studio`, `ai.studio`, `*.vercel.app`) are REJECTED.
 * - Substring spoofs, `null`, `javascript:`, and non-HTTPS remote origins are REJECTED.
 */
export function isAllowedCorsOrigin(
  origin: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!origin) return true;
  const trimmed = origin.trim();
  if (!trimmed || trimmed === "null") return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  const normalizedOrigin = parsed.origin.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();

  // Localhost loopback (http or https)
  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  ) {
    return true;
  }

  // Exact configured origins (including explicit custom origins from server env only)
  const configuredOrigins = [
    ...splitConfiguredList(env.CORS_ALLOWED_ORIGINS),
    ...splitConfiguredList(env.APP_URL)
  ];
  for (const entry of configuredOrigins) {
    try {
      const entryUrl = new URL(entry);
      if (entryUrl.protocol === "https:" && entryUrl.origin.toLowerCase() === normalizedOrigin) {
        return true;
      }
    } catch {
      if (parsed.protocol === "https:" && entry === hostname) {
        return true;
      }
    }
  }

  // All non-local origins MUST use HTTPS
  if (parsed.protocol !== "https:") {
    return false;
  }

  // Exact configured custom tenant hostnames (HTTPS only, sourced strictly from server env)
  const tenantDomains = splitConfiguredList(env.ALLOWED_TENANT_DOMAINS);
  if (tenantDomains.includes(hostname)) {
    return true;
  }

  if (EXACT_ALLOWED_HOSTNAMES.has(hostname)) {
    return true;
  }

  if (VERCEL_PROJECT_PREVIEW_HOST_RE.test(hostname)) {
    return true;
  }

  return false;
}

/**
 * Strictly sanitizes `x-client-session-id` before interpolating into `Set-Cookie`.
 * Rejects semicolons, quotes, CR/LF, spaces, control chars, or oversized inputs,
 * falling back to a fresh 128-bit cryptographic random identifier.
 */
export function sanitizeClientSessionCookieValue(raw: unknown): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (CLIENT_SESSION_ID_REGEX.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomBytes(16).toString("hex");
}

export class CsrfConfigurationError extends Error {
  public readonly code = "CSRF_CONFIG_ERROR";
  constructor(message = "CSRF_HMAC_SECRET is not configured for this environment.") {
    super(message);
    this.name = "CsrfConfigurationError";
  }
}

export function isProductionOrPreviewEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.NODE_ENV === "production" ||
    env.VERCEL_ENV === "production" ||
    env.VERCEL_ENV === "preview"
  );
}

// Local development / unit-test fallback ONLY (never used in Production or Preview).
const DEV_ONLY_EPHEMERAL_CSRF_SECRET = crypto.randomBytes(32).toString("hex");
let warnedDevEphemeralCsrf = false;

export interface CsrfSecretReadiness {
  configured: boolean;
  ephemeralAllowed: boolean;
  failClosed: boolean;
  envLabel: string;
}

/**
 * Reports whether the dedicated `CSRF_HMAC_SECRET` is configured (never reveals its value).
 */
export function checkCsrfSecretReadiness(
  env: NodeJS.ProcessEnv = process.env
): CsrfSecretReadiness {
  const configured = typeof env.CSRF_HMAC_SECRET === "string" && env.CSRF_HMAC_SECRET.trim().length > 0;
  const prodOrPreview = isProductionOrPreviewEnv(env);
  return {
    configured,
    ephemeralAllowed: !prodOrPreview,
    failClosed: !configured && prodOrPreview,
    envLabel: env.VERCEL_ENV || env.NODE_ENV || "unknown"
  };
}

/**
 * Resolves the dedicated CSRF HMAC-SHA256 signing key.
 * - Uses ONLY `CSRF_HMAC_SECRET` (never falls back to `FORENSIC_HMAC_SECRET_V2`).
 * - In Production or Preview, returns `null` when missing so callers fail closed (HTTP 503).
 * - Outside Production/Preview (local dev / automated unit tests), falls back to a process-local
 *   random key with a single-shot warning log.
 */
function resolveCsrfSigningKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const configured = typeof env.CSRF_HMAC_SECRET === "string" ? env.CSRF_HMAC_SECRET.trim() : "";
  if (configured) {
    return crypto.createHash("sha256").update(`finops_csrf_v2:${configured}`, "utf8").digest();
  }
  if (isProductionOrPreviewEnv(env)) {
    return null;
  }
  if (!warnedDevEphemeralCsrf && env.NODE_ENV !== "test") {
    warnedDevEphemeralCsrf = true;
    console.warn(
      "[CSRF Security] CSRF_HMAC_SECRET is not set in local non-production environment; using process-local ephemeral key."
    );
  }
  return crypto
    .createHash("sha256")
    .update(`finops_csrf_v2_dev:${DEV_ONLY_EPHEMERAL_CSRF_SECRET}`, "utf8")
    .digest();
}

export interface CsrfTokenVerifyResult {
  valid: boolean;
  reason?: "CONFIG_ERROR" | "MALFORMED" | "EXPIRED" | "NOT_YET_VALID" | "INVALID_SIGNATURE";
  issuedAtSec?: number;
  expiresAtSec?: number;
}

/**
 * Generates a signed CSRF v2 token with explicit server-enforced expiration:
 * `v2.<iatSec>.<expSec>.<nonceHex48>.<hmacSha256Hex64>`
 */
export function generateSignedCsrfToken(
  env: NodeJS.ProcessEnv = process.env,
  options?: { nowMs?: number; ttlSeconds?: number }
): string {
  const key = resolveCsrfSigningKey(env);
  if (!key) {
    throw new CsrfConfigurationError();
  }
  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  const ttlSec = Math.max(
    60,
    Math.min(CSRF_COOKIE_MAX_AGE_SECONDS, Math.floor(options?.ttlSeconds ?? CSRF_COOKIE_MAX_AGE_SECONDS))
  );
  const expSec = nowSec + ttlSec;
  const nonce = crypto.randomBytes(24).toString("hex");
  const payload = `v2.${nowSec}.${expSec}.${nonce}`;
  const sig = crypto.createHmac("sha256", key).update(payload, "utf8").digest("hex");
  return `${payload}.${sig}`;
}

/**
 * Verifies a signed CSRF v2 token: structure, HMAC-SHA256 signature (timing-safe),
 * issued-at skew check, and explicit expiration.
 */
export function verifySignedCsrfTokenDetailed(
  token: unknown,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): CsrfTokenVerifyResult {
  const key = resolveCsrfSigningKey(env);
  if (!key) {
    return { valid: false, reason: "CONFIG_ERROR" };
  }
  if (typeof token !== "string") {
    return { valid: false, reason: "MALFORMED" };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 5) {
    return { valid: false, reason: "MALFORMED" };
  }
  const [version, iatRaw, expRaw, nonce, sig] = parts;
  if (
    version !== "v2" ||
    !/^\d{10,12}$/.test(iatRaw) ||
    !/^\d{10,12}$/.test(expRaw) ||
    !/^[0-9a-f]{48}$/.test(nonce) ||
    !/^[0-9a-f]{64}$/.test(sig)
  ) {
    return { valid: false, reason: "MALFORMED" };
  }

  const iatSec = Number(iatRaw);
  const expSec = Number(expRaw);
  if (
    !Number.isSafeInteger(iatSec) ||
    !Number.isSafeInteger(expSec) ||
    expSec <= iatSec ||
    expSec - iatSec > CSRF_COOKIE_MAX_AGE_SECONDS + CSRF_CLOCK_SKEW_SECONDS
  ) {
    return { valid: false, reason: "MALFORMED" };
  }

  const payload = `v2.${iatRaw}.${expRaw}.${nonce}`;
  const expected = crypto.createHmac("sha256", key).update(payload, "utf8").digest("hex");
  const a = Buffer.from(sig, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: "INVALID_SIGNATURE" };
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (iatSec > nowSec + CSRF_CLOCK_SKEW_SECONDS) {
    return { valid: false, reason: "NOT_YET_VALID", issuedAtSec: iatSec, expiresAtSec: expSec };
  }
  if (nowSec >= expSec) {
    return { valid: false, reason: "EXPIRED", issuedAtSec: iatSec, expiresAtSec: expSec };
  }

  return { valid: true, issuedAtSec: iatSec, expiresAtSec: expSec };
}

export function verifySignedCsrfToken(
  token: unknown,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): boolean {
  return verifySignedCsrfTokenDetailed(token, env, nowMs).valid;
}

export function shouldReuseExistingCsrfCookie(
  existingCookieToken: unknown,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): { reuse: boolean; expiresAtSec?: number } {
  const check = verifySignedCsrfTokenDetailed(existingCookieToken, env, nowMs);
  if (!check.valid || !check.expiresAtSec) {
    return { reuse: false };
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (check.expiresAtSec - nowSec > CSRF_RENEW_THRESHOLD_SECONDS) {
    return { reuse: true, expiresAtSec: check.expiresAtSec };
  }
  return { reuse: false };
}

export function timingSafeStringsEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a.trim(), "utf8");
  const bufB = Buffer.from(b.trim(), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function buildCsrfCookieHeader(
  signedToken: string,
  options?: { secure?: boolean; maxAgeSeconds?: number }
): string {
  const maxAge = Math.max(0, Math.floor(options?.maxAgeSeconds ?? CSRF_COOKIE_MAX_AGE_SECONDS));
  const attrs = [
    `${CSRF_COOKIE_NAME}=${encodeURIComponent(signedToken)}`,
    "Path=/api",
    "HttpOnly",
    options?.secure ? "SameSite=None" : "SameSite=Lax",
    `Max-Age=${maxAge}`
  ];
  if (options?.secure) {
    attrs.push("Secure", "Partitioned");
  }
  return attrs.join("; ");
}

export interface CsrfEvaluationResult {
  allowed: boolean;
  httpStatus?: 403 | 503;
  code?:
    | "CSRF_CONFIG_ERROR"
    | "CSRF_ORIGIN_FORBIDDEN"
    | "CSRF_CROSS_SITE_FORBIDDEN"
    | "CSRF_TOKEN_REQUIRED"
    | "CSRF_TOKEN_EXPIRED"
    | "CSRF_TOKEN_INVALID";
  message?: string;
}

/**
 * Evaluates a state-changing HTTP request against strict Origin, Fetch Metadata (`Sec-Fetch-Site`),
 * and HMAC-SHA256 signed double-submit CSRF protections (with explicit expiration):
 * - Always rejects disallowed `Origin` headers.
 * - Rejects `Sec-Fetch-Site: cross-site` unless paired with an explicitly allowed `Origin`.
 * - Fails closed with HTTP 503 (`CSRF_CONFIG_ERROR`) in Production/Preview when `CSRF_HMAC_SECRET` is absent.
 * - Whenever `X-CSRF-Token` AND `finops_csrf` cookie are present, ALWAYS enforces timing-safe equality,
 *   valid HMAC-SHA256 signature, and unexpired timestamp (even when `Authorization: Bearer` is present).
 * - Pure cookie-authenticated requests (cookies present, NO `Authorization: Bearer`) ALWAYS require a
 *   valid signed double-submit pair (never accepts `X-Requested-With` or arbitrary header).
 * - Bearer-authenticated requests without an `X-CSRF-Token` header remain compatible when Origin and
 *   Fetch Metadata pass (browsers cannot attach `Authorization: Bearer` cross-site automatically).
 */
export function evaluateCsrfRequest(
  headers: Record<string, any>,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): CsrfEvaluationResult {
  const rawOrigin = typeof headers?.origin === "string" ? headers.origin.trim() : "";
  if (rawOrigin && !isAllowedCorsOrigin(rawOrigin, env)) {
    return {
      allowed: false,
      httpStatus: 403,
      code: "CSRF_ORIGIN_FORBIDDEN",
      message: "Origine non autorisée pour cette mutation."
    };
  }

  const secFetchSite =
    typeof headers?.["sec-fetch-site"] === "string"
      ? headers["sec-fetch-site"].trim().toLowerCase()
      : "";
  if (secFetchSite === "cross-site" && (!rawOrigin || !isAllowedCorsOrigin(rawOrigin, env))) {
    return {
      allowed: false,
      httpStatus: 403,
      code: "CSRF_CROSS_SITE_FORBIDDEN",
      message: "Requête cross-site refusée par la politique CSRF."
    };
  }

  const cookieHeader = typeof headers?.cookie === "string" ? headers.cookie : "";
  const cookies = parseCookieHeader(cookieHeader);
  const cookieCsrf = cookies[CSRF_COOKIE_NAME];
  const headerCsrf =
    typeof headers?.["x-csrf-token"] === "string" ? headers["x-csrf-token"].trim() : "";
  const authHeader =
    typeof headers?.authorization === "string" ? headers.authorization.trim() : "";
  const hasBearerAuth = authHeader.toLowerCase().startsWith("bearer ") && authHeader.length > 10;

  const hasAnyAuthCookie = Boolean(
    cookies.finops_auth_sid ||
      cookies.finops_device_token ||
      cookies.finops_kiosk_token ||
      cookies.finops_sess
  );

  // Fail closed in Production/Preview when CSRF_HMAC_SECRET is missing and CSRF verification applies.
  const needsSecret = Boolean(cookieCsrf) || (hasAnyAuthCookie && !hasBearerAuth);
  if (needsSecret && !resolveCsrfSigningKey(env)) {
    return {
      allowed: false,
      httpStatus: 503,
      code: "CSRF_CONFIG_ERROR",
      message: "Configuration de sécurité CSRF indisponible sur cet environnement."
    };
  }

  // Case 1: finops_csrf cookie is present AND caller presented X-CSRF-Token -> ALWAYS strictly verify pair.
  if (cookieCsrf && headerCsrf) {
    if (!timingSafeStringsEqual(cookieCsrf, headerCsrf)) {
      return {
        allowed: false,
        httpStatus: 403,
        code: "CSRF_TOKEN_INVALID",
        message: "Jeton anti-CSRF incohérent avec la session."
      };
    }
    const verified = verifySignedCsrfTokenDetailed(headerCsrf, env, nowMs);
    if (!verified.valid) {
      if (verified.reason === "CONFIG_ERROR") {
        return {
          allowed: false,
          httpStatus: 503,
          code: "CSRF_CONFIG_ERROR",
          message: "Configuration de sécurité CSRF indisponible sur cet environnement."
        };
      }
      if (verified.reason === "EXPIRED") {
        return {
          allowed: false,
          httpStatus: 403,
          code: "CSRF_TOKEN_EXPIRED",
          message: "Jeton anti-CSRF expiré. Veuillez renouveler le jeton."
        };
      }
      return {
        allowed: false,
        httpStatus: 403,
        code: "CSRF_TOKEN_INVALID",
        message: "Jeton anti-CSRF invalide ou falsifié."
      };
    }
    return { allowed: true };
  }

  // Case 2: Cookie-authenticated request WITHOUT Bearer -> ALWAYS require valid double-submit pair.
  if (cookieCsrf && !hasBearerAuth) {
    return {
      allowed: false,
      httpStatus: 403,
      code: "CSRF_TOKEN_REQUIRED",
      message: "Jeton anti-CSRF manquant."
    };
  }

  if (hasAnyAuthCookie && !hasBearerAuth) {
    return {
      allowed: false,
      httpStatus: 403,
      code: "CSRF_TOKEN_REQUIRED",
      message: "Jeton anti-CSRF signé et lié au cookie requis."
    };
  }

  // Case 3: Bearer-authenticated request without CSRF cookie/header pair passes ONLY because
  // Origin + Fetch Metadata already passed and browsers never auto-attach Authorization cross-site.
  return { allowed: true };
}
