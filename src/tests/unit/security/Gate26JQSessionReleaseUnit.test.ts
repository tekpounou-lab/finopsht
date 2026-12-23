// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  UNIQUE_SESSION_COOKIE_NAME,
  anyTokenMatchesTimingSafe,
  buildAllClearSessionCookieHeaders,
  generateOpaqueCookieSecret,
  hashSessionToken,
  readUniqueSessionCookies
} from "../../../domains/security/UniqueSessionService";
import { UniqueSessionClient } from "../../../services/security/UniqueSessionClient";
import { CSRFService } from "../../../services/security/CSRFService";

describe("Gate 26J-Q — Session Release Unit Tests", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    UniqueSessionClient.resetLocalState();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("1. readUniqueSessionCookies keeps ALL unique ftds_* duplicates and ignores legacy headers/cookies", () => {
    const stale = generateOpaqueCookieSecret();
    const valid = generateOpaqueCookieSecret();
    const header = [
      `finops_sess=legacy123`,
      `${UNIQUE_SESSION_COOKIE_NAME}=${valid}`,
      `${UNIQUE_SESSION_COOKIE_NAME}=${stale}`,
      `${UNIQUE_SESSION_COOKIE_NAME}=${valid}`,
      `${UNIQUE_SESSION_COOKIE_NAME}=not_ftds_value`
    ].join("; ");

    const cookies = readUniqueSessionCookies({
      headers: {
        cookie: header,
        "x-client-session-id": "ftds_forged_header_value"
      }
    });

    expect(cookies).toEqual([valid, stale]);
    expect(anyTokenMatchesTimingSafe(hashSessionToken(valid), cookies)).toBe(true);
    expect(anyTokenMatchesTimingSafe(hashSessionToken(generateOpaqueCookieSecret()), cookies)).toBe(false);
  });

  it("2. buildAllClearSessionCookieHeaders clears BOTH CHIPS partitioned and legacy unpartitioned cookies on HTTPS", () => {
    const secureHeaders = buildAllClearSessionCookieHeaders({ secure: true });
    expect(secureHeaders).toHaveLength(2);
    expect(secureHeaders[0]).toContain(`${UNIQUE_SESSION_COOKIE_NAME}=`);
    expect(secureHeaders[0]).toContain("Path=/api");
    expect(secureHeaders[0]).toContain("HttpOnly");
    expect(secureHeaders[0]).toContain("SameSite=None");
    expect(secureHeaders[0]).toContain("Secure");
    expect(secureHeaders[0]).toContain("Partitioned");
    expect(secureHeaders[0]).toContain("Max-Age=0");

    expect(secureHeaders[1]).toContain(`${UNIQUE_SESSION_COOKIE_NAME}=`);
    expect(secureHeaders[1]).toContain("Path=/api");
    expect(secureHeaders[1]).toContain("HttpOnly");
    expect(secureHeaders[1]).toContain("SameSite=Lax");
    expect(secureHeaders[1]).toContain("Secure");
    expect(secureHeaders[1]).not.toContain("Partitioned");
    expect(secureHeaders[1]).toContain("Max-Age=0");

    const httpHeaders = buildAllClearSessionCookieHeaders({ secure: false });
    expect(httpHeaders).toHaveLength(1);
    expect(httpHeaders[0]).toContain("SameSite=Lax");
    expect(httpHeaders[0]).not.toContain("Secure");
    expect(httpHeaders[0]).not.toContain("Partitioned");
  });

  it("3. UniqueSessionClient.release sends credentials/CSRF/Authorization and rotates x-csrf-token on 200 RELEASED", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, released: true, status: "RELEASED" }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": "rotated_csrf_after_release"
        }
      })
    );
    globalThis.fetch = mockFetch as any;

    const fakeUser: any = {
      uid: "uid_release_ok",
      getIdToken: vi.fn().mockResolvedValue("fake-id-token")
    };

    const result = await UniqueSessionClient.release(fakeUser, { force: true });
    expect(result).toEqual({
      ok: true,
      released: true,
      status: "RELEASED",
      httpStatus: 200
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/security/session/release");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    expect(init.headers.Authorization).toBe("Bearer fake-id-token");
    expect(init.headers["X-Requested-With"]).toBe("XMLHttpRequest");
    expect(init.headers["X-CSRF-Token"]).toBeTruthy();
    expect(CSRFService.getCsrfToken()).toBe("rotated_csrf_after_release");
  });

  it("4. UniqueSessionClient.release NEVER pretends success on HTTP 409/503, invalid JSON, or network errors", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fakeUser: any = {
      uid: "uid_release_fail",
      getIdToken: vi.fn().mockResolvedValue("secret-id-token-must-not-log")
    };

    // 4a. 409 SESSION_TOKEN_MISMATCH
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "SESSION_TOKEN_MISMATCH",
          code: "SESSION_TOKEN_MISMATCH",
          message: "Impossible de libérer la session active d'un autre appareil."
        }),
        { status: 409, headers: { "Content-Type": "application/json" } }
      )
    ) as any;
    const mismatch = await UniqueSessionClient.release(fakeUser, { force: true });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.released).toBe(false);
    expect(mismatch.httpStatus).toBe(409);
    expect(mismatch.code).toBe("SESSION_TOKEN_MISMATCH");

    // 4b. 503 SESSION_STORE_UNAVAILABLE
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ code: "SESSION_STORE_UNAVAILABLE", message: "Service indisponible." }),
        { status: 503, headers: { "Content-Type": "application/json" } }
      )
    ) as any;
    const unavailable = await UniqueSessionClient.release(fakeUser, { force: true });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.released).toBe(false);
    expect(unavailable.httpStatus).toBe(503);
    expect(unavailable.code).toBe("SESSION_STORE_UNAVAILABLE");

    // 4c. Malformed 200 payload
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response("not-json", { status: 200, headers: { "Content-Type": "text/plain" } })
    ) as any;
    const badJson = await UniqueSessionClient.release(fakeUser, { force: true });
    expect(badJson.ok).toBe(false);
    expect(badJson.released).toBe(false);
    expect(badJson.code).toBe("INVALID_RELEASE_RESPONSE");

    // 4d. Network failure
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch")) as any;
    const netErr = await UniqueSessionClient.release(fakeUser, { force: true });
    expect(netErr.ok).toBe(false);
    expect(netErr.released).toBe(false);
    expect(netErr.code).toBe("NETWORK_UNAVAILABLE");

    // Ensure warnings were emitted without leaking the token
    expect(warnSpy).toHaveBeenCalledTimes(4);
    for (const call of warnSpy.mock.calls) {
      expect(call.join(" ")).not.toContain("secret-id-token-must-not-log");
    }
  });

  it("5. UniqueSessionClient.release(null) returns truthful NO_USER without calling fetch", async () => {
    const mockFetch = vi.fn();
    globalThis.fetch = mockFetch as any;
    const res = await UniqueSessionClient.release(null, { force: true });
    expect(res).toEqual({ ok: true, released: false, status: "NO_USER" });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
