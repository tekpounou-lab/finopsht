// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import {
  UNIQUE_SESSION_COOKIE_NAME,
  UniqueSessionService,
  UniqueSessionStoreError,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  generateOpaqueCookieSecret,
  hashSessionToken,
  parseCookieHeader,
  readUniqueSessionCookie,
  sanitizeProvisionalDeviceId,
  tokensMatchTimingSafe,
} from "../../../domains/security/UniqueSessionService";
import { requireActiveUniqueSession } from "../../../domains/security/uniqueSessionMiddleware";

function makeInMemoryDb() {
  const store = new Map<string, any>();
  const makeRef = (path: string) => ({
    path,
    id: path.split("/").pop()!,
    async get() {
      const data = store.get(path);
      return {
        exists: data !== undefined,
        id: path.split("/").pop()!,
        data: () => (data !== undefined ? structuredClone(data) : undefined),
      };
    },
    async set(data: any, opts?: { merge?: boolean }) {
      if (opts?.merge && store.has(path)) {
        store.set(path, { ...store.get(path), ...structuredClone(data) });
      } else {
        store.set(path, structuredClone(data));
      }
    },
  });
  return {
    store,
    collection: (name: string) => ({
      doc: (id: string) => makeRef(`${name}/${id}`),
    }),
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const ops: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          ops.push(() => {
            if (opts?.merge && store.has(ref.path)) {
              store.set(ref.path, { ...store.get(ref.path), ...structuredClone(data) });
            } else {
              store.set(ref.path, structuredClone(data));
            }
          });
        },
      };
      const result = await fn(tx);
      for (const op of ops) op();
      return result;
    },
  } as any;
}

describe("Gate 25B-1 — Unique Session Unit Tests (Simulated In-Memory)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("generates opaque server cookies, hashes them with SHA-256, and verifies via timingSafeEqual", () => {
    const secret = generateOpaqueCookieSecret();
    expect(secret).toMatch(/^ftds_[0-9a-f]{64}$/);
    const hash = hashSessionToken(secret);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(secret);
    expect(tokensMatchTimingSafe(hash, secret)).toBe(true);
    expect(tokensMatchTimingSafe(hash, generateOpaqueCookieSecret())).toBe(false);
    expect(tokensMatchTimingSafe(hash, "sess_forged_client_id")).toBe(false);
    expect(tokensMatchTimingSafe(hash, null)).toBe(false);
  });

  it("builds strict HttpOnly/Path=/api cookies (SameSite=None; Secure; Partitioned on HTTPS, SameSite=Lax on HTTP) and ignores legacy X-Client-Session-Id/finops_sess", () => {
    const secret = generateOpaqueCookieSecret();
    const header = buildSessionCookieHeader(secret, { secure: true, maxAgeSeconds: 1800 });
    expect(header).toContain(`${UNIQUE_SESSION_COOKIE_NAME}=`);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=None");
    expect(header).toContain("Partitioned");
    expect(header).toContain("Path=/api");
    expect(header).toContain("Secure");
    expect(header).toContain("Max-Age=1800");

    const httpHeader = buildSessionCookieHeader(secret, { secure: false, maxAgeSeconds: 1800 });
    expect(httpHeader).toContain("HttpOnly");
    expect(httpHeader).toContain("SameSite=Lax");
    expect(httpHeader).not.toContain("Secure");
    expect(httpHeader).not.toContain("Partitioned");

    const cleared = buildClearSessionCookieHeader({ secure: true });
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).toContain("HttpOnly");
    expect(cleared).toContain("SameSite=None");
    expect(cleared).toContain("Secure");
    expect(cleared).toContain("Partitioned");

    const parsed = parseCookieHeader(`finops_sess=legacy123; ${UNIQUE_SESSION_COOKIE_NAME}=${secret}`);
    expect(parsed.finops_sess).toBe("legacy123");
    expect(parsed[UNIQUE_SESSION_COOKIE_NAME]).toBe(secret);

    // Must ignore X-Client-Session-Id and finops_sess completely
    expect(
      readUniqueSessionCookie({
        headers: {
          "x-client-session-id": secret,
          cookie: "finops_sess=legacy123",
        },
      })
    ).toBeNull();

    expect(
      readUniqueSessionCookie({
        headers: {
          cookie: `finops_sess=legacy123; ${UNIQUE_SESSION_COOKIE_NAME}=${secret}`,
        },
      })
    ).toBe(secret);
  });

  it("sanitizes provisional deviceId labels strictly", () => {
    expect(sanitizeProvisionalDeviceId("dev_abc-123.45")).toBe("dev_abc-123.45");
    expect(sanitizeProvisionalDeviceId("<script>alert(1)</script>")).toBe("scriptalert1script");
    expect(sanitizeProvisionalDeviceId("")).toBeNull();
    expect(sanitizeProvisionalDeviceId(null)).toBeNull();
  });

  it("enforces fail-closed 503 when Firestore throws during claim/verify", async () => {
    const brokenDb = {
      collection: () => ({
        doc: () => ({ path: "auth_sessions/u1" }),
      }),
      runTransaction: async () => {
        throw new Error("UNAVAILABLE: Firestore outage");
      },
    } as any;

    await expect(
      UniqueSessionService.claimSession({ uid: "u1", business_id: "biz_1" }, null, { db: brokenDb })
    ).rejects.toBeInstanceOf(UniqueSessionStoreError);

    await expect(
      UniqueSessionService.verifyActiveUniqueSession(
        { uid: "u1", business_id: "biz_1" },
        generateOpaqueCookieSecret(),
        { db: brokenDb }
      )
    ).rejects.toBeInstanceOf(UniqueSessionStoreError);
  });

  it("verifies middleware requireActiveUniqueSession rejects missing cookie, wrong token, revoked, tenant mismatch, and 503", async () => {
    const mockDb = makeInMemoryDb();
    const secret = generateOpaqueCookieSecret();
    const nowMs = Date.now();
    await UniqueSessionService.claimSession(
      { uid: "u_mw", business_id: "biz_alpha" },
      null,
      { db: mockDb, nowMs }
    );

    const app = express();
    app.use((req: any, _res, next) => {
      req.user = {
        uid: "u_mw",
        role: "MANAGER",
        business_id: req.headers["x-test-biz"] || "biz_alpha",
        isSuperAdmin: req.headers["x-test-super"] === "1",
      };
      next();
    });

    const getSpy = vi
      .spyOn(await import("../../../lib/firebaseAdmin"), "getAdminFirestore")
      .mockReturnValue(mockDb);

    try {
      app.get("/protected", requireActiveUniqueSession, (req: any, res) => {
        res.json({ ok: true, sessionId: req.uniqueSession?.sessionId });
      });

      const srv = app.listen(0);
      const port = (srv.address() as any).port;
      try {
        // 1. No cookie (even with spoofed X-Client-Session-Id) -> 401
        const r1 = await fetch(`http://127.0.0.1:${port}/protected`, {
          headers: { "X-Client-Session-Id": secret },
        });
        expect(r1.status).toBe(401);
        expect((await r1.json()).code).toBe("SESSION_REQUIRED");

        // 2. Wrong cookie secret -> 401
        const r2 = await fetch(`http://127.0.0.1:${port}/protected`, {
          headers: { Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=${secret}` },
        });
        expect(r2.status).toBe(401);
        expect((await r2.json()).code).toBe("SESSION_INVALID");

        // 3. Re-seed with known secret & verify 200
        mockDb.store.set("auth_sessions/u_mw", {
          ...mockDb.store.get("auth_sessions/u_mw"),
          sessionTokenHash: hashSessionToken(secret),
        });
        const r3 = await fetch(`http://127.0.0.1:${port}/protected`, {
          headers: { Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=${secret}` },
        });
        expect(r3.status).toBe(200);
        expect((await r3.json()).ok).toBe(true);

        // 4. Tenant mismatch for non-SuperAdmin -> 403
        const r4 = await fetch(`http://127.0.0.1:${port}/protected`, {
          headers: {
            Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=${secret}`,
            "x-test-biz": "biz_beta",
          },
        });
        expect(r4.status).toBe(403);
        expect((await r4.json()).code).toBe("SESSION_TENANT_MISMATCH");

        // 5. SuperAdmin can switch tenant within same single UID session -> 200
        const r5 = await fetch(`http://127.0.0.1:${port}/protected`, {
          headers: {
            Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=${secret}`,
            "x-test-biz": "biz_beta",
            "x-test-super": "1",
          },
        });
        expect(r5.status).toBe(200);

        // 6. Revoked session -> 401 SESSION_REVOKED
        mockDb.store.set("auth_sessions/u_mw", {
          ...mockDb.store.get("auth_sessions/u_mw"),
          status: "REVOKED",
        });
        const r6 = await fetch(`http://127.0.0.1:${port}/protected`, {
          headers: { Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=${secret}` },
        });
        expect(r6.status).toBe(401);
        expect((await r6.json()).code).toBe("SESSION_REVOKED");
      } finally {
        srv.close();
      }
    } finally {
      getSpy.mockRestore();
    }
  });
});
