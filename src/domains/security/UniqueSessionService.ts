import crypto from "crypto";
import type { Request } from "express";
import { getAdminFirestore } from "../../lib/firebaseAdmin";
import { isInvalidTenantId } from "../../modules/workflow/approval/serverAuthMiddleware";

/**
 * FINOPS ERP — FTDS GATE 25B-1: SINGLE ACTIVE SESSION PER USER
 *
 * Authoritative server-side store: `auth_sessions/{uid}` (Admin SDK only;
 * blocked to all client SDKs by firestore.rules catch-all `allow read, write: if false`).
 *
 * Security invariants:
 * - Cookie `finops_auth_sid` holds an opaque 256-bit random secret generated strictly server-side.
 * - Only its SHA-256 hash (`sessionTokenHash`) is persisted in Firestore.
 * - Comparisons use `crypto.timingSafeEqual`.
 * - Legacy `finops_sess` and `X-Client-Session-Id` are NEVER trusted as session proofs.
 * - `deviceId` is strictly provisional/informational (NOT cryptographic proof before Gate 25C).
 * - Never calls `revokeRefreshTokens(uid)` on login.
 * - All state transitions run inside Firestore Admin SDK transactions.
 * - All Firestore outages fail closed (never mint phantom sessions or allow bypass).
 */

export const UNIQUE_SESSION_COOKIE_NAME = "finops_auth_sid";
export const AUTH_SESSIONS_COLLECTION = "auth_sessions";

export const SESSION_IDLE_TTL_MS = 30 * 60 * 1000; // 30 min idle expiry
export const SESSION_ABSOLUTE_MAX_MS = 12 * 60 * 60 * 1000; // 12h absolute cap
export const HEARTBEAT_MIN_WRITE_INTERVAL_MS = 60 * 1000; // bounded writes: max 1/min/UID

export type UniqueSessionStatus = "ACTIVE" | "RELEASED" | "EXPIRED" | "REVOKED";

export interface UniqueSessionActor {
  uid: string;
  business_id?: string;
  isSuperAdmin?: boolean;
}

export interface AuthSessionDocument {
  uid: string;
  sessionId: string;
  sessionTokenHash: string;
  status: UniqueSessionStatus;
  deviceId: string | null;
  activeBusinessId: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  createdAtMs: number;
  lastSeenAtMs: number;
  expiresAtMs: number;
  version: number;
  releasedAt?: string | null;
  expiredAt?: string | null;
  revokedAt?: string | null;
}

export interface UniqueSessionSummary {
  uid: string;
  sessionId: string;
  status: UniqueSessionStatus;
  activeBusinessId: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  version: number;
}

export type ClaimSessionResult =
  | {
      ok: true;
      httpStatus: 201 | 200;
      action: "CREATED" | "REUSED" | "EXPIRED_AND_CREATED";
      session: UniqueSessionSummary;
      cookieSecret: string | null; // non-null when a fresh cookie must be issued
    }
  | {
      ok: false;
      httpStatus: 409;
      code: "SESSION_ALREADY_ACTIVE";
      message: string;
    };

export type ReleaseSessionResult =
  | {
      ok: true;
      httpStatus: 200;
      released: boolean;
      status: UniqueSessionStatus | "NONE";
      clearCookie: boolean;
    }
  | {
      ok: false;
      httpStatus: 409;
      code: "SESSION_TOKEN_MISMATCH";
      message: string;
    };

export type HeartbeatSessionResult =
  | {
      ok: true;
      httpStatus: 200;
      renewed: boolean;
      session: UniqueSessionSummary;
    }
  | {
      ok: false;
      httpStatus: 401;
      code:
        | "SESSION_REQUIRED"
        | "SESSION_INVALID"
        | "SESSION_EXPIRED"
        | "SESSION_RELEASED"
        | "SESSION_REVOKED";
      message: string;
    };

export type SessionStatusResult = {
  active: boolean;
  status: UniqueSessionStatus | "NONE";
  ownsSession: boolean;
  session?: UniqueSessionSummary;
};

export type VerifyActiveSessionResult =
  | {
      ok: true;
      session: UniqueSessionSummary;
    }
  | {
      ok: false;
      httpStatus: 401 | 403;
      code:
        | "SESSION_REQUIRED"
        | "SESSION_INVALID"
        | "SESSION_EXPIRED"
        | "SESSION_RELEASED"
        | "SESSION_REVOKED"
        | "SESSION_TENANT_MISMATCH";
      message: string;
    };

export class UniqueSessionStoreError extends Error {
  public readonly code = "SESSION_STORE_UNAVAILABLE";
  constructor(message = "Session store is temporarily unavailable.") {
    super(message);
    this.name = "UniqueSessionStoreError";
  }
}

export function generateOpaqueSessionId(): string {
  return `asid_${crypto.randomBytes(24).toString("hex")}`;
}

export function generateOpaqueCookieSecret(): string {
  return `ftds_${crypto.randomBytes(32).toString("hex")}`;
}

export function hashSessionToken(rawSecret: string): string {
  return crypto.createHash("sha256").update(rawSecret, "utf8").digest("hex");
}

export function tokensMatchTimingSafe(storedHash: unknown, presentedSecret: unknown): boolean {
  if (typeof storedHash !== "string" || typeof presentedSecret !== "string") return false;
  const cleanStored = storedHash.trim();
  const cleanPresented = presentedSecret.trim();
  if (!cleanStored || !cleanPresented || !cleanPresented.startsWith("ftds_")) return false;
  const presentedHash = hashSessionToken(cleanPresented);
  const a = Buffer.from(cleanStored, "utf8");
  const b = Buffer.from(presentedHash, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function anyTokenMatchesTimingSafe(
  storedHash: unknown,
  presented: unknown
): boolean {
  if (Array.isArray(presented)) {
    return presented.some((item) => tokensMatchTimingSafe(storedHash, item));
  }
  return tokensMatchTimingSafe(storedHash, presented);
}

export function sanitizeProvisionalDeviceId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Strictly allow benign label characters; never treat as cryptographic identity proof.
  const cleaned = trimmed.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 80);
  return cleaned || null;
}

function normalizeBusinessId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || isInvalidTenantId(trimmed)) return null;
  return trimmed;
}

/**
 * Parses a standard HTTP Cookie header into a key/value map without extra dependencies.
 */
export function parseCookieHeader(cookieHeader: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (typeof cookieHeader !== "string" || !cookieHeader.trim()) return result;

  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

/**
 * Extracts ALL candidate FTDS session cookies named `finops_auth_sid` from `req.headers.cookie`.
 * Prevents a stale legacy (unpartitioned) cookie from shadowing a newer CHIPS (`Partitioned`)
 * cookie during rollout transitions. Strictly ignores `X-Client-Session-Id`, `finops_sess`, etc.
 */
export function readUniqueSessionCookies(req: Pick<Request, "headers">): string[] {
  const cookieHeader = req.headers?.cookie;
  if (typeof cookieHeader !== "string" || !cookieHeader.trim()) return [];
  const seen = new Set<string>();
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key !== UNIQUE_SESSION_COOKIE_NAME) continue;
    const rawVal = part.slice(eqIdx + 1).trim();
    let decoded = rawVal;
    try {
      decoded = decodeURIComponent(rawVal);
    } catch {
      decoded = rawVal;
    }
    const clean = decoded.trim();
    if (clean && clean.startsWith("ftds_")) {
      seen.add(clean);
    }
  }
  return Array.from(seen);
}

/**
 * Extracts the authoritative FTDS session cookie ONLY from `req.headers.cookie`.
 * Intentionally ignores `X-Client-Session-Id`, `finops_sess`, headers, query, and body.
 */
export function readUniqueSessionCookie(req: Pick<Request, "headers">): string | null {
  const cookies = parseCookieHeader(req.headers?.cookie);
  const value = cookies[UNIQUE_SESSION_COOKIE_NAME];
  if (!value || !value.startsWith("ftds_")) return null;
  return value.trim();
}

export function shouldUseSecureCookie(req?: Pick<Request, "secure" | "headers">): boolean {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL === "1" ||
    Boolean(process.env.K_SERVICE)
  ) {
    return true;
  }
  if (!req) return false;
  if (req.secure) return true;
  const forwardedProto = String(req.headers?.["x-forwarded-proto"] || "").toLowerCase();
  return forwardedProto.split(",")[0].trim() === "https";
}

export function buildSessionCookieHeader(
  cookieSecret: string,
  options?: { secure?: boolean; maxAgeSeconds?: number }
): string {
  const maxAge = Math.max(
    0,
    Math.floor(options?.maxAgeSeconds ?? SESSION_IDLE_TTL_MS / 1000)
  );
  const attrs = [
    `${UNIQUE_SESSION_COOKIE_NAME}=${encodeURIComponent(cookieSecret)}`,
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

export function buildClearSessionCookieHeader(options?: { secure?: boolean }): string {
  const attrs = [
    `${UNIQUE_SESSION_COOKIE_NAME}=`,
    "Path=/api",
    "HttpOnly",
    options?.secure ? "SameSite=None" : "SameSite=Lax",
    "Max-Age=0"
  ];
  if (options?.secure) {
    attrs.push("Secure", "Partitioned");
  }
  return attrs.join("; ");
}

/**
 * Returns Set-Cookie clearing headers for both current CHIPS (`Partitioned`) and legacy
 * unpartitioned (`SameSite=Lax; Secure`) cookies on HTTPS so stale duplicates cannot linger.
 */
export function buildAllClearSessionCookieHeaders(options?: { secure?: boolean }): string[] {
  const primary = buildClearSessionCookieHeader(options);
  if (!options?.secure) {
    return [primary];
  }
  const legacyUnpartitioned = [
    `${UNIQUE_SESSION_COOKIE_NAME}=`,
    "Path=/api",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    "Secure"
  ].join("; ");
  return [primary, legacyUnpartitioned];
}

function toSummary(doc: AuthSessionDocument): UniqueSessionSummary {
  return {
    uid: doc.uid,
    sessionId: doc.sessionId,
    status: doc.status,
    activeBusinessId: doc.activeBusinessId ?? null,
    createdAt: doc.createdAt,
    lastSeenAt: doc.lastSeenAt,
    expiresAt: doc.expiresAt,
    version: doc.version
  };
}

function computeNextExpiresAtMs(createdAtMs: number, nowMs: number, idleTtlMs: number): number {
  const absoluteCapMs = createdAtMs + SESSION_ABSOLUTE_MAX_MS;
  return Math.min(nowMs + idleTtlMs, absoluteCapMs);
}

function isDocExpired(doc: Partial<AuthSessionDocument>, nowMs: number): boolean {
  const expiresMs =
    typeof doc.expiresAtMs === "number" && Number.isFinite(doc.expiresAtMs)
      ? doc.expiresAtMs
      : doc.expiresAt
        ? Date.parse(doc.expiresAt)
        : 0;
  return !expiresMs || Number.isNaN(expiresMs) || expiresMs <= nowMs;
}

function resolveDocCreatedAtMs(doc: Partial<AuthSessionDocument>, nowMs: number): number {
  if (typeof doc.createdAtMs === "number" && Number.isFinite(doc.createdAtMs)) {
    return doc.createdAtMs;
  }
  if (doc.createdAt) {
    const parsed = Date.parse(doc.createdAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return nowMs;
}

function resolveDocLastSeenAtMs(doc: Partial<AuthSessionDocument>, fallbackMs: number): number {
  if (typeof doc.lastSeenAtMs === "number" && Number.isFinite(doc.lastSeenAtMs)) {
    return doc.lastSeenAtMs;
  }
  if (doc.lastSeenAt) {
    const parsed = Date.parse(doc.lastSeenAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallbackMs;
}

function resolveFirestore(injectedDb?: FirebaseFirestore.Firestore): FirebaseFirestore.Firestore {
  try {
    return injectedDb || getAdminFirestore();
  } catch (err: any) {
    throw new UniqueSessionStoreError(err?.message || "Firestore Admin unavailable.");
  }
}

export class UniqueSessionService {
  /**
   * Atomically claims or idempotently reuses the single active session for `actor.uid`.
   * - First login / released / revoked / expired session -> 201 CREATED with fresh opaque cookie secret.
   * - Active session + matching server-issued cookie -> 200 REUSED (multi-tab safe!).
   * - Active session + missing or non-matching cookie -> 409 SESSION_ALREADY_ACTIVE (never overwrites!).
   */
  static async claimSession(
    actor: UniqueSessionActor,
    presentedCookieSecret: string | string[] | null,
    options?: {
      deviceId?: unknown;
      db?: FirebaseFirestore.Firestore;
      nowMs?: number;
      idleTtlMs?: number;
    }
  ): Promise<ClaimSessionResult> {
    if (!actor?.uid || typeof actor.uid !== "string" || !actor.uid.trim()) {
      throw new Error("MISSING_UID");
    }

    const uid = actor.uid.trim();
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const idleTtlMs = options?.idleTtlMs ?? SESSION_IDLE_TTL_MS;
    const activeBusinessId = normalizeBusinessId(actor.business_id);
    const provisionalDeviceId = sanitizeProvisionalDeviceId(options?.deviceId);
    const db = resolveFirestore(options?.db);
    const sessionRef = db.collection(AUTH_SESSIONS_COLLECTION).doc(uid);

    // Pre-generate candidate credentials outside retry loop; only persisted if we win creation.
    const candidateSessionId = generateOpaqueSessionId();
    const candidateCookieSecret = generateOpaqueCookieSecret();
    const candidateTokenHash = hashSessionToken(candidateCookieSecret);

    try {
      return await db.runTransaction(async (tx): Promise<ClaimSessionResult> => {
        const snap = await tx.get(sessionRef);

        if (!snap.exists) {
          const expiresAtMs = computeNextExpiresAtMs(nowMs, nowMs, idleTtlMs);
          const created: AuthSessionDocument = {
            uid,
            sessionId: candidateSessionId,
            sessionTokenHash: candidateTokenHash,
            status: "ACTIVE",
            deviceId: provisionalDeviceId,
            activeBusinessId,
            createdAt: nowIso,
            lastSeenAt: nowIso,
            expiresAt: new Date(expiresAtMs).toISOString(),
            createdAtMs: nowMs,
            lastSeenAtMs: nowMs,
            expiresAtMs,
            version: 1,
            releasedAt: null,
            expiredAt: null,
            revokedAt: null
          };
          tx.set(sessionRef, created);
          return {
            ok: true,
            httpStatus: 201,
            action: "CREATED",
            session: toSummary(created),
            cookieSecret: candidateCookieSecret
          };
        }

        const existing = snap.data() as AuthSessionDocument;
        const prevVersion = typeof existing.version === "number" ? existing.version : 0;

        if (existing.uid && existing.uid !== uid) {
          throw new Error("SESSION_UID_CORRUPTION");
        }

        const expired = existing.status === "ACTIVE" && isDocExpired(existing, nowMs);

        if (existing.status === "ACTIVE" && !expired) {
          // Idempotent reuse strictly requires matching the server-issued HttpOnly cookie secret
          if (anyTokenMatchesTimingSafe(existing.sessionTokenHash, presentedCookieSecret)) {
            const createdAtMs = resolveDocCreatedAtMs(existing, nowMs);
            const nextExpiresAtMs = computeNextExpiresAtMs(createdAtMs, nowMs, idleTtlMs);
            const nextBusinessId = activeBusinessId ?? existing.activeBusinessId ?? null;
            const lastSeenAtMs = resolveDocLastSeenAtMs(existing, 0);
            const shouldWrite =
              nextBusinessId !== (existing.activeBusinessId ?? null) ||
              nowMs - lastSeenAtMs >= HEARTBEAT_MIN_WRITE_INTERVAL_MS ||
              nextExpiresAtMs > (existing.expiresAtMs ?? 0) + HEARTBEAT_MIN_WRITE_INTERVAL_MS;

            if (!shouldWrite) {
              return {
                ok: true,
                httpStatus: 200,
                action: "REUSED",
                session: toSummary(existing),
                cookieSecret: null
              };
            }

            const updated: AuthSessionDocument = {
              ...existing,
              uid,
              activeBusinessId: nextBusinessId,
              lastSeenAt: nowIso,
              expiresAt: new Date(nextExpiresAtMs).toISOString(),
              lastSeenAtMs: nowMs,
              expiresAtMs: nextExpiresAtMs,
              version: prevVersion + 1
            };
            tx.set(sessionRef, updated, { merge: true });
            return {
              ok: true,
              httpStatus: 200,
              action: "REUSED",
              session: toSummary(updated),
              cookieSecret: null
            };
          }

          // Active session owned by another browser/device: refuse cleanly without overwriting!
          return {
            ok: false,
            httpStatus: 409,
            code: "SESSION_ALREADY_ACTIVE",
            message:
              "Une session est déjà active sur un autre appareil ou navigateur. Déconnectez-vous depuis cet appareil ou attendez son expiration."
          };
        }

        // Existing session is RELEASED, REVOKED, EXPIRED, or ACTIVE-past-expiresAt -> mint a new session
        const expiresAtMs = computeNextExpiresAtMs(nowMs, nowMs, idleTtlMs);
        const replacement: AuthSessionDocument = {
          uid,
          sessionId: candidateSessionId,
          sessionTokenHash: candidateTokenHash,
          status: "ACTIVE",
          deviceId: provisionalDeviceId,
          activeBusinessId,
          createdAt: nowIso,
          lastSeenAt: nowIso,
          expiresAt: new Date(expiresAtMs).toISOString(),
          createdAtMs: nowMs,
          lastSeenAtMs: nowMs,
          expiresAtMs,
          version: prevVersion + 1,
          releasedAt: null,
          expiredAt: expired ? nowIso : existing.expiredAt ?? null,
          revokedAt: null
        };
        tx.set(sessionRef, replacement);
        return {
          ok: true,
          httpStatus: 201,
          action: expired ? "EXPIRED_AND_CREATED" : "CREATED",
          session: toSummary(replacement),
          cookieSecret: candidateCookieSecret
        };
      });
    } catch (err: any) {
      if (err instanceof UniqueSessionStoreError) throw err;
      throw new UniqueSessionStoreError(err?.message || "Failed to claim unique session.");
    }
  }

  /**
   * Releases the caller's active session strictly if the cookie secret matches.
   * Another device cannot release the active session without holding the cookie secret.
   */
  static async releaseSession(
    actor: UniqueSessionActor,
    presentedCookieSecret: string | string[] | null,
    options?: {
      db?: FirebaseFirestore.Firestore;
      nowMs?: number;
    }
  ): Promise<ReleaseSessionResult> {
    if (!actor?.uid || typeof actor.uid !== "string" || !actor.uid.trim()) {
      throw new Error("MISSING_UID");
    }

    const uid = actor.uid.trim();
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const db = resolveFirestore(options?.db);
    const sessionRef = db.collection(AUTH_SESSIONS_COLLECTION).doc(uid);

    try {
      return await db.runTransaction(async (tx): Promise<ReleaseSessionResult> => {
        const snap = await tx.get(sessionRef);
        if (!snap.exists) {
          return {
            ok: true,
            httpStatus: 200,
            released: false,
            status: "NONE",
            clearCookie: true
          };
        }

        const existing = snap.data() as AuthSessionDocument;
        const prevVersion = typeof existing.version === "number" ? existing.version : 0;

        if (existing.status === "ACTIVE" && isDocExpired(existing, nowMs)) {
          tx.set(
            sessionRef,
            {
              status: "EXPIRED",
              expiredAt: nowIso,
              lastSeenAt: nowIso,
              lastSeenAtMs: nowMs,
              version: prevVersion + 1
            },
            { merge: true }
          );
          return {
            ok: true,
            httpStatus: 200,
            released: false,
            status: "EXPIRED",
            clearCookie: true
          };
        }

        if (existing.status !== "ACTIVE") {
          return {
            ok: true,
            httpStatus: 200,
            released: false,
            status: existing.status,
            clearCookie: true
          };
        }

        if (!anyTokenMatchesTimingSafe(existing.sessionTokenHash, presentedCookieSecret)) {
          return {
            ok: false,
            httpStatus: 409,
            code: "SESSION_TOKEN_MISMATCH",
            message: "Impossible de libérer la session active d'un autre appareil."
          };
        }

        tx.set(
          sessionRef,
          {
            status: "RELEASED",
            releasedAt: nowIso,
            lastSeenAt: nowIso,
            lastSeenAtMs: nowMs,
            version: prevVersion + 1
          },
          { merge: true }
        );

        return {
          ok: true,
          httpStatus: 200,
          released: true,
          status: "RELEASED",
          clearCookie: true
        };
      });
    } catch (err: any) {
      if (err instanceof UniqueSessionStoreError) throw err;
      throw new UniqueSessionStoreError(err?.message || "Failed to release unique session.");
    }
  }

  /**
   * Bounded sliding heartbeat/renewal for the owning browser session.
   * Respects `SESSION_ABSOLUTE_MAX_MS` and `HEARTBEAT_MIN_WRITE_INTERVAL_MS`.
   * Never revives a RELEASED, REVOKED, or EXPIRED session.
   */
  static async heartbeatSession(
    actor: UniqueSessionActor,
    presentedCookieSecret: string | string[] | null,
    options?: {
      db?: FirebaseFirestore.Firestore;
      nowMs?: number;
      idleTtlMs?: number;
      minWriteIntervalMs?: number;
    }
  ): Promise<HeartbeatSessionResult> {
    if (!actor?.uid || typeof actor.uid !== "string" || !actor.uid.trim()) {
      throw new Error("MISSING_UID");
    }

    const hasCandidate = Array.isArray(presentedCookieSecret)
      ? presentedCookieSecret.length > 0
      : Boolean(presentedCookieSecret);
    if (!hasCandidate) {
      return {
        ok: false,
        httpStatus: 401,
        code: "SESSION_REQUIRED",
        message: "Aucune session active sur ce navigateur."
      };
    }

    const uid = actor.uid.trim();
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const idleTtlMs = options?.idleTtlMs ?? SESSION_IDLE_TTL_MS;
    const minWriteIntervalMs = options?.minWriteIntervalMs ?? HEARTBEAT_MIN_WRITE_INTERVAL_MS;
    const activeBusinessId = normalizeBusinessId(actor.business_id);
    const db = resolveFirestore(options?.db);
    const sessionRef = db.collection(AUTH_SESSIONS_COLLECTION).doc(uid);

    try {
      return await db.runTransaction(async (tx): Promise<HeartbeatSessionResult> => {
        const snap = await tx.get(sessionRef);
        if (!snap.exists) {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_REQUIRED",
            message: "Aucune session active trouvée."
          };
        }

        const existing = snap.data() as AuthSessionDocument;
        const prevVersion = typeof existing.version === "number" ? existing.version : 0;

        if (existing.status === "RELEASED") {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_RELEASED",
            message: "Cette session a été fermée."
          };
        }
        if (existing.status === "REVOKED") {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_REVOKED",
            message: "Cette session a été révoquée."
          };
        }
        if (existing.status === "EXPIRED") {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_EXPIRED",
            message: "Cette session a expiré."
          };
        }

        if (isDocExpired(existing, nowMs)) {
          tx.set(
            sessionRef,
            {
              status: "EXPIRED",
              expiredAt: nowIso,
              lastSeenAt: nowIso,
              lastSeenAtMs: nowMs,
              version: prevVersion + 1
            },
            { merge: true }
          );
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_EXPIRED",
            message: "Cette session a expiré."
          };
        }

        if (!anyTokenMatchesTimingSafe(existing.sessionTokenHash, presentedCookieSecret)) {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_INVALID",
            message: "Session invalide pour ce navigateur."
          };
        }

        const createdAtMs = resolveDocCreatedAtMs(existing, nowMs);
        const lastSeenAtMs = resolveDocLastSeenAtMs(existing, 0);
        const nextBusinessId = activeBusinessId ?? existing.activeBusinessId ?? null;
        const businessChanged = nextBusinessId !== (existing.activeBusinessId ?? null);

        if (!businessChanged && nowMs - lastSeenAtMs < minWriteIntervalMs) {
          return {
            ok: true,
            httpStatus: 200,
            renewed: false,
            session: toSummary(existing)
          };
        }

        const nextExpiresAtMs = computeNextExpiresAtMs(createdAtMs, nowMs, idleTtlMs);
        const updated: AuthSessionDocument = {
          ...existing,
          uid,
          activeBusinessId: nextBusinessId,
          lastSeenAt: nowIso,
          expiresAt: new Date(nextExpiresAtMs).toISOString(),
          lastSeenAtMs: nowMs,
          expiresAtMs: nextExpiresAtMs,
          version: prevVersion + 1
        };
        tx.set(sessionRef, updated, { merge: true });

        return {
          ok: true,
          httpStatus: 200,
          renewed: true,
          session: toSummary(updated)
        };
      });
    } catch (err: any) {
      if (err instanceof UniqueSessionStoreError) throw err;
      throw new UniqueSessionStoreError(err?.message || "Failed to renew unique session.");
    }
  }

  /**
   * Returns sanitized status strictly for `actor.uid`.
   * Never exposes `sessionId`, `deviceId`, or `sessionTokenHash` if caller does not own the session.
   */
  static async getSessionStatus(
    actor: UniqueSessionActor,
    presentedCookieSecret: string | string[] | null,
    options?: {
      db?: FirebaseFirestore.Firestore;
      nowMs?: number;
    }
  ): Promise<SessionStatusResult> {
    if (!actor?.uid || typeof actor.uid !== "string" || !actor.uid.trim()) {
      throw new Error("MISSING_UID");
    }

    const uid = actor.uid.trim();
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const db = resolveFirestore(options?.db);
    const sessionRef = db.collection(AUTH_SESSIONS_COLLECTION).doc(uid);

    try {
      return await db.runTransaction(async (tx): Promise<SessionStatusResult> => {
        const snap = await tx.get(sessionRef);
        if (!snap.exists) {
          return { active: false, status: "NONE", ownsSession: false };
        }

        const existing = snap.data() as AuthSessionDocument;
        const prevVersion = typeof existing.version === "number" ? existing.version : 0;

        if (existing.status === "ACTIVE" && isDocExpired(existing, nowMs)) {
          tx.set(
            sessionRef,
            {
              status: "EXPIRED",
              expiredAt: nowIso,
              lastSeenAt: nowIso,
              lastSeenAtMs: nowMs,
              version: prevVersion + 1
            },
            { merge: true }
          );
          return { active: false, status: "EXPIRED", ownsSession: false };
        }

        if (existing.status !== "ACTIVE") {
          return { active: false, status: existing.status, ownsSession: false };
        }

        const ownsSession = anyTokenMatchesTimingSafe(existing.sessionTokenHash, presentedCookieSecret);
        if (!ownsSession) {
          return { active: true, status: "ACTIVE", ownsSession: false };
        }

        return {
          active: true,
          status: "ACTIVE",
          ownsSession: true,
          session: toSummary(existing)
        };
      });
    } catch (err: any) {
      if (err instanceof UniqueSessionStoreError) throw err;
      throw new UniqueSessionStoreError(err?.message || "Failed to read unique session status.");
    }
  }

  /**
   * Fail-closed verification used by `requireActiveUniqueSession` middleware.
   * Checks UID match, ACTIVE status, expiry, timing-safe cookie hash, and tenant coherence.
   */
  static async verifyActiveUniqueSession(
    actor: UniqueSessionActor,
    presentedCookieSecret: string | string[] | null,
    options?: {
      db?: FirebaseFirestore.Firestore;
      nowMs?: number;
    }
  ): Promise<VerifyActiveSessionResult> {
    if (!actor?.uid || typeof actor.uid !== "string" || !actor.uid.trim()) {
      return {
        ok: false,
        httpStatus: 401,
        code: "SESSION_REQUIRED",
        message: "Authentification requise."
      };
    }

    const hasCandidate = Array.isArray(presentedCookieSecret)
      ? presentedCookieSecret.length > 0
      : Boolean(presentedCookieSecret);
    if (!hasCandidate) {
      return {
        ok: false,
        httpStatus: 401,
        code: "SESSION_REQUIRED",
        message: "Session active requise sur ce navigateur."
      };
    }

    const uid = actor.uid.trim();
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const actorBusinessId = normalizeBusinessId(actor.business_id);
    const db = resolveFirestore(options?.db);
    const sessionRef = db.collection(AUTH_SESSIONS_COLLECTION).doc(uid);

    try {
      return await db.runTransaction(async (tx): Promise<VerifyActiveSessionResult> => {
        const snap = await tx.get(sessionRef);
        if (!snap.exists) {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_REQUIRED",
            message: "Aucune session active trouvée."
          };
        }

        const existing = snap.data() as AuthSessionDocument;
        const prevVersion = typeof existing.version === "number" ? existing.version : 0;

        if (existing.uid && existing.uid !== uid) {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_INVALID",
            message: "Session incohérente avec l'utilisateur authentifié."
          };
        }

        if (existing.status === "RELEASED") {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_RELEASED",
            message: "Cette session a été fermée."
          };
        }
        if (existing.status === "REVOKED") {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_REVOKED",
            message: "Cette session a été révoquée."
          };
        }
        if (existing.status === "EXPIRED") {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_EXPIRED",
            message: "Cette session a expiré."
          };
        }

        if (isDocExpired(existing, nowMs)) {
          tx.set(
            sessionRef,
            {
              status: "EXPIRED",
              expiredAt: nowIso,
              lastSeenAt: nowIso,
              lastSeenAtMs: nowMs,
              version: prevVersion + 1
            },
            { merge: true }
          );
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_EXPIRED",
            message: "Cette session a expiré."
          };
        }

        if (!anyTokenMatchesTimingSafe(existing.sessionTokenHash, presentedCookieSecret)) {
          return {
            ok: false,
            httpStatus: 401,
            code: "SESSION_INVALID",
            message: "Session invalide pour ce navigateur."
          };
        }

        // Tenant coherence check (SUPER_ADMIN may switch tenants inside their single UID session)
        if (
          !actor.isSuperAdmin &&
          actorBusinessId &&
          existing.activeBusinessId &&
          existing.activeBusinessId !== actorBusinessId
        ) {
          return {
            ok: false,
            httpStatus: 403,
            code: "SESSION_TENANT_MISMATCH",
            message: "Le contexte d'entreprise de la session ne correspond pas au tenant autorisé."
          };
        }

        return {
          ok: true,
          session: toSummary(existing)
        };
      });
    } catch (err: any) {
      if (err instanceof UniqueSessionStoreError) throw err;
      throw new UniqueSessionStoreError(err?.message || "Failed to verify unique session.");
    }
  }
}
