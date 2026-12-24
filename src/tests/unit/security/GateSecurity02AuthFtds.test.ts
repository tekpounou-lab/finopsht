import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AddressInfo } from "net";

const { mockStore, mockVerifyIdToken } = vi.hoisted(() => ({
  mockStore: new Map<string, any>(),
  mockVerifyIdToken: vi.fn()
}));

function buildSnap(docPath: string) {
  const data = mockStore.get(docPath);
  return {
    exists: data !== undefined,
    id: docPath.split("/").pop(),
    data: () => (data ? structuredClone(data) : undefined)
  };
}

function makeQuery(col: string, filters: Array<{ field: string; op: string; value: any }> = []) {
  return {
    where: (field: string, op: string, value: any) =>
      makeQuery(col, [...filters, { field, op, value }]),
    limit: () => makeQuery(col, filters),
    get: async () => {
      const docs: any[] = [];
      for (const [k, v] of mockStore.entries()) {
        if (!k.startsWith(`${col}/`) || k.slice(col.length + 1).includes("/")) continue;
        const ok = filters.every((f) => (f.op === "==" ? v?.[f.field] === f.value : true));
        if (ok) docs.push({ id: k.slice(col.length + 1), exists: true, data: () => structuredClone(v) });
      }
      return { empty: docs.length === 0, size: docs.length, docs };
    },
    doc: (docId?: string) => {
      const id = docId || `auto_${Math.random().toString(36).slice(2, 10)}`;
      const fullPath = `${col}/${id}`;
      return {
        id,
        path: fullPath,
        get: async () => buildSnap(fullPath),
        set: async (data: any, opts?: { merge?: boolean }) => {
          mockStore.set(
            fullPath,
            opts?.merge ? { ...(mockStore.get(fullPath) || {}), ...structuredClone(data) } : structuredClone(data)
          );
        }
      };
    }
  };
}

function makeMockDb() {
  return {
    collection: (col: string) => makeQuery(col),
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      const tx = {
        get: async (ref: any) => buildSnap(ref.path),
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          mockStore.set(
            ref.path,
            opts?.merge ? { ...(mockStore.get(ref.path) || {}), ...structuredClone(data) } : structuredClone(data)
          );
        },
        update: (ref: any, data: any) => {
          mockStore.set(ref.path, { ...(mockStore.get(ref.path) || {}), ...structuredClone(data) });
        }
      };
      return cb(tx);
    }
  };
}

vi.mock("../../../lib/firebaseAdmin", () => {
  const db = makeMockDb();
  return {
    getAdminFirestore: () => db,
    getAdminApp: () => ({ name: "test-sec02b" }),
    getAdminAuth: () => ({ verifyIdToken: mockVerifyIdToken }),
    checkAdminStorageAvailability: async () => ({ available: false }),
    getAdminStorageBucket: () => null,
    invalidateStorageAvailabilityCache: () => {}
  };
});

import {
  CSRF_COOKIE_MAX_AGE_SECONDS,
  CSRF_COOKIE_NAME,
  CSRF_RENEW_THRESHOLD_SECONDS,
  checkCsrfSecretReadiness,
  evaluateCsrfRequest,
  generateSignedCsrfToken,
  isAllowedCorsOrigin,
  sanitizeClientSessionCookieValue,
  shouldReuseExistingCsrfCookie,
  verifySignedCsrfToken,
  verifySignedCsrfTokenDetailed
} from "../../../domains/security/httpSecurityPolicy";
import { CSRFService } from "../../../services/security/CSRFService";
import {
  authenticateIdentityOnly,
  getRevocationDegradedStats,
  resetRevocationDegradedStatsForTests,
  shouldAllowRevocationFallback
} from "../../../modules/workflow/approval/serverAuthMiddleware";
import {
  AUTH_SESSIONS_COLLECTION,
  SESSION_IDLE_TTL_MS,
  UniqueSessionService,
  generateOpaqueCookieSecret,
  hashSessionToken,
  readUniqueSessionCookies
} from "../../../domains/security/UniqueSessionService";
import {
  TRUSTED_DEVICES_COLLECTION,
  USER_DEVICE_BINDINGS_COLLECTION,
  TrustedDeviceService,
  hashDeviceSecret
} from "../../../domains/security/TrustedDeviceService";
import { createApp } from "../../../../server";

describe("GATE SECURITY-02 / SECURITY-02B — Auth / FTDS / HTTP Security Remediation", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    mockStore.clear();
    mockVerifyIdToken.mockReset();
    resetRevocationDegradedStatsForTests();
    CSRFService.clearCsrfToken();
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  describe("F1 — Strict Anchored CORS Allowlist (no shared suffixes)", () => {
    it("accepts exact allowed hosts, project Vercel previews, localhost, and server-configured tenant domains", () => {
      const env = {
        ALLOWED_TENANT_DOMAINS: "erp.client-haiti.ht",
        CORS_ALLOWED_ORIGINS: "https://portal.partner.test",
        APP_URL: "https://app.finopsht.test"
      };
      expect(isAllowedCorsOrigin(undefined, env)).toBe(true);
      expect(isAllowedCorsOrigin("http://localhost:5173", env)).toBe(true);
      expect(isAllowedCorsOrigin("http://127.0.0.1:3000", env)).toBe(true);
      expect(isAllowedCorsOrigin("https://finopsht.vercel.app", env)).toBe(true);
      expect(isAllowedCorsOrigin("https://finopsht-abc123-tekpounou-labs-projects.vercel.app", env)).toBe(true);
      expect(isAllowedCorsOrigin("https://finopsht.web.app", env)).toBe(true);
      expect(isAllowedCorsOrigin("https://erp.client-haiti.ht", env)).toBe(true);
      expect(isAllowedCorsOrigin("https://portal.partner.test", env)).toBe(true);
      expect(isAllowedCorsOrigin("https://app.finopsht.test", env)).toBe(true);
    });

    it("rejects shared platform suffixes (.run.app, .ai.studio, ai.studio), third-party vercel.app, spoofs, null, and javascript:", () => {
      const env = { ALLOWED_TENANT_DOMAINS: "erp.client-haiti.ht" };
      for (const badOrigin of [
        "https://evil-attacker.run.app",
        "https://evil-attacker.ai.studio",
        "https://ai.studio",
        "https://evil-attacker.vercel.app",
        "https://evil-localhost.com",
        "https://finopsht.vercel.app.evil.com",
        "http://finopsht.vercel.app",
        "https://evil-erp.client-haiti.ht",
        "https://unknown-origin.example",
        "null",
        "javascript:alert(1)"
      ]) {
        expect(isAllowedCorsOrigin(badOrigin, env), `should reject ${badOrigin}`).toBe(false);
      }
    });
  });

  describe("F3 — CSRF v2 Lifecycle, Explicit Expiry & Dedicated Secret", () => {
    const SECRET_A = { CSRF_HMAC_SECRET: "sec02b_secret_instance_a_min_32_bytes" };
    const SECRET_B = { CSRF_HMAC_SECRET: "sec02b_secret_instance_b_min_32_bytes" };

    it("signs v2 tokens with explicit expiry, rejects expired/malformed/cross-instance/forged tokens", () => {
      const nowMs = Date.now();
      const signed = generateSignedCsrfToken(SECRET_A, { nowMs, ttlSeconds: 3600 });
      expect(signed.startsWith("v2.")).toBe(true);
      expect(verifySignedCsrfToken(signed, SECRET_A, nowMs)).toBe(true);

      // Different instance secret -> rejected
      expect(verifySignedCsrfTokenDetailed(signed, SECRET_B, nowMs).reason).toBe("INVALID_SIGNATURE");

      // Expired token -> rejected as EXPIRED
      expect(verifySignedCsrfTokenDetailed(signed, SECRET_A, nowMs + 3601 * 1000).reason).toBe("EXPIRED");
      expect(
        evaluateCsrfRequest(
          {
            origin: "https://finopsht.vercel.app",
            cookie: `finops_auth_sid=ftds_abc; ${CSRF_COOKIE_NAME}=${signed}`,
            "x-csrf-token": signed
          },
          SECRET_A,
          nowMs + 3601 * 1000
        ).code
      ).toBe("CSRF_TOKEN_EXPIRED");

      // Malformed / unsigned / v1-like tokens -> rejected
      for (const bad of ["arbitrary", "a.b", "a.b.c.d.e", `v1.${"a".repeat(48)}.${"b".repeat(64)}`]) {
        expect(verifySignedCsrfToken(bad, SECRET_A, nowMs)).toBe(false);
      }

      // Proactive renewal threshold: reuse when >30m left, renew when <=30m left
      expect(shouldReuseExistingCsrfCookie(signed, SECRET_A, nowMs).reuse).toBe(true);
      expect(
        shouldReuseExistingCsrfCookie(
          signed,
          SECRET_A,
          nowMs + (3600 - CSRF_RENEW_THRESHOLD_SECONDS + 10) * 1000
        ).reuse
      ).toBe(false);
    });

    it("fails closed without CSRF_HMAC_SECRET in Production/Preview and NEVER falls back to FORENSIC_HMAC_SECRET_V2", () => {
      const prodOnlyForensic = {
        NODE_ENV: "production",
        VERCEL_ENV: "production",
        FORENSIC_HMAC_SECRET_V2: "forensic_must_not_be_reused"
      };
      const previewOnlyForensic = {
        VERCEL_ENV: "preview",
        FORENSIC_HMAC_SECRET_V2: "forensic_must_not_be_reused"
      };

      for (const env of [prodOnlyForensic, previewOnlyForensic]) {
        expect(checkCsrfSecretReadiness(env).failClosed).toBe(true);
        expect(() => generateSignedCsrfToken(env)).toThrow();
        const evalRes = evaluateCsrfRequest(
          {
            origin: "https://finopsht.vercel.app",
            cookie: `finops_auth_sid=ftds_123; ${CSRF_COOKIE_NAME}=v2.1700000000.1700003600.${"a".repeat(48)}.${"b".repeat(64)}`,
            "x-csrf-token": `v2.1700000000.1700003600.${"a".repeat(48)}.${"b".repeat(64)}`
          },
          env
        );
        expect(evalRes.allowed).toBe(false);
        expect(evalRes.httpStatus).toBe(503);
        expect(evalRes.code).toBe("CSRF_CONFIG_ERROR");
      }

      // Cross-check: token signed with FORENSIC_HMAC_SECRET_V2 is NOT valid when CSRF_HMAC_SECRET is set
      const forensicOnlyToken = generateSignedCsrfToken({ CSRF_HMAC_SECRET: "forensic_must_not_be_reused" });
      expect(verifySignedCsrfToken(forensicOnlyToken, SECRET_A)).toBe(false);
    });

    it("enforces Origin, Fetch Metadata (even for .run.app!), cookie-auth double-submit, and Bearer compatibility", () => {
      const signed = generateSignedCsrfToken(SECRET_A);

      // .run.app cross-site MUST now be rejected
      expect(
        evaluateCsrfRequest(
          { origin: "https://evil-attacker.run.app", "sec-fetch-site": "cross-site" },
          SECRET_A
        ).code
      ).toBe("CSRF_ORIGIN_FORBIDDEN");

      expect(
        evaluateCsrfRequest({ "sec-fetch-site": "cross-site" }, SECRET_A).code
      ).toBe("CSRF_CROSS_SITE_FORBIDDEN");

      // Cookie-auth mutation without Bearer and without CSRF cookie -> REQUIRED
      expect(
        evaluateCsrfRequest(
          {
            cookie: "finops_auth_sid=ftds_abc123",
            "x-requested-with": "XMLHttpRequest",
            "x-csrf-token": "fake_header"
          },
          SECRET_A
        ).code
      ).toBe("CSRF_TOKEN_REQUIRED");

      // Desynced cookie vs header -> INVALID (even WITH Bearer!)
      expect(
        evaluateCsrfRequest(
          {
            origin: "https://finopsht.vercel.app",
            authorization: "Bearer valid_firebase_id_token",
            cookie: `finops_auth_sid=ftds_abc123; ${CSRF_COOKIE_NAME}=${signed}`,
            "x-csrf-token": "forged_or_desynced"
          },
          SECRET_A
        ).code
      ).toBe("CSRF_TOKEN_INVALID");

      // Valid double-submit with FTDS cookie -> ALLOWED
      expect(
        evaluateCsrfRequest(
          {
            origin: "https://finopsht.vercel.app",
            cookie: `finops_auth_sid=ftds_abc123; ${CSRF_COOKIE_NAME}=${signed}`,
            "x-csrf-token": signed
          },
          SECRET_A
        ).allowed
      ).toBe(true);

      // Raw Bearer fetch (e.g. legacy Cash/Till callers without X-CSRF-Token) on allowed Origin -> ALLOWED
      expect(
        evaluateCsrfRequest(
          {
            origin: "https://finopsht.vercel.app",
            authorization: "Bearer valid_firebase_id_token",
            cookie: `finops_auth_sid=ftds_abc123; ${CSRF_COOKIE_NAME}=${signed}`
          },
          SECRET_A
        ).allowed
      ).toBe(true);

      // CSRFService.rotateTokens() never replaces cached v2 token with unsigned random hex
      CSRFService.setCsrfToken(signed);
      CSRFService.rotateTokens();
      expect(CSRFService.getCsrfToken()).toBe(signed);
    });
  });

  describe("F4 — Narrow Revocation Check Alerting & Production Fail-Closed", () => {
    it("does NOT treat bare auth/internal-error as Identity Toolkit outage", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      process.env.NODE_ENV = "test";
      const bareInternal: any = new Error("Some unexpected internal bug");
      bareInternal.code = "auth/internal-error";
      mockVerifyIdToken.mockRejectedValueOnce(bareInternal);

      const res: any = {
        statusCode: 200,
        body: null,
        status(c: number) { this.statusCode = c; return this; },
        json(b: any) { this.body = b; return this; }
      };

      await authenticateIdentityOnly(
        { headers: { authorization: "Bearer some_tok" } } as any,
        res,
        vi.fn()
      );
      expect(res.statusCode).toBe(401);
      expect(res.body.error).toBe("INVALID_TOKEN");
      expect(getRevocationDegradedStats().totalDegraded).toBe(0);
      expect(mockVerifyIdToken).toHaveBeenCalledTimes(1); // NO fallback checkRevoked=false call!
      expect(errSpy).not.toHaveBeenCalled();
    });

    it("throttles AUTH_REVOCATION_CHECK_DEGRADED alerts and fails closed in Production on explicit outages", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(shouldAllowRevocationFallback({ NODE_ENV: "production" })).toBe(false);
      expect(shouldAllowRevocationFallback({ VERCEL_ENV: "production" })).toBe(false);
      expect(
        shouldAllowRevocationFallback({ NODE_ENV: "production", ALLOW_AUTH_REVOCATION_FALLBACK: "true" })
      ).toBe(true);
      expect(shouldAllowRevocationFallback({ NODE_ENV: "test" })).toBe(true);

      process.env.NODE_ENV = "production";
      delete process.env.ALLOW_AUTH_REVOCATION_FALLBACK;

      const makeRes = () => {
        const res: any = { statusCode: 200, body: null };
        res.status = (c: number) => { res.statusCode = c; return res; };
        res.json = (b: any) => { res.body = b; return res; };
        return res;
      };

      // Explicit Identity Toolkit API outage -> 503 + throttled alert
      mockVerifyIdToken.mockRejectedValueOnce(new Error("Identity Toolkit API has not been used in project"));
      const res1 = makeRes();
      await authenticateIdentityOnly(
        { headers: { authorization: "Bearer valid_shape_tok" } } as any,
        res1,
        vi.fn()
      );
      expect(res1.statusCode).toBe(503);
      expect(res1.body.code).toBe("AUTH_REVOCATION_UNAVAILABLE");

      // auth/network-request-failed -> 503 + suppressed counter
      const netErr: any = new Error("network failed");
      netErr.code = "auth/network-request-failed";
      mockVerifyIdToken.mockRejectedValueOnce(netErr);
      const res2 = makeRes();
      await authenticateIdentityOnly(
        { headers: { authorization: "Bearer valid_shape_tok" } } as any,
        res2,
        vi.fn()
      );
      expect(res2.statusCode).toBe(503);
      const stats = getRevocationDegradedStats();
      expect(stats.totalDegraded).toBe(2);
      expect(stats.suppressedSinceLastLog).toBe(1);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(String(errSpy.mock.calls[0][0])).toContain("AUTH_REVOCATION_CHECK_DEGRADED");

      // Genuine revoked token & disabled user ALWAYS return 401
      const revokedErr: any = new Error("Token revoked");
      revokedErr.code = "auth/id-token-revoked";
      mockVerifyIdToken.mockRejectedValueOnce(revokedErr);
      const res3 = makeRes();
      await authenticateIdentityOnly(
        { headers: { authorization: "Bearer revoked_tok" } } as any,
        res3,
        vi.fn()
      );
      expect(res3.statusCode).toBe(401);
      expect(res3.body.error).toBe("TOKEN_REVOKED");

      const disabledErr: any = new Error("User disabled");
      disabledErr.code = "auth/user-disabled";
      mockVerifyIdToken.mockRejectedValueOnce(disabledErr);
      const res4 = makeRes();
      await authenticateIdentityOnly(
        { headers: { authorization: "Bearer disabled_tok" } } as any,
        res4,
        vi.fn()
      );
      expect(res4.statusCode).toBe(401);
      expect(res4.body.error).toBe("USER_DISABLED");
    });
  });

  describe("F5 — Harmonized Multi-Cookie FTDS Verification", () => {
    it("accepts valid cookie alongside stale duplicate in both orders across claim/heartbeat/status/verify/release", async () => {
      const uid = "uid_f5_user";
      const validSecret = generateOpaqueCookieSecret();
      const staleSecret = generateOpaqueCookieSecret();
      const nowMs = Date.now();

      mockStore.set(`${AUTH_SESSIONS_COLLECTION}/${uid}`, {
        uid,
        sessionId: "asid_f5",
        sessionTokenHash: hashSessionToken(validSecret),
        status: "ACTIVE",
        deviceId: null,
        activeBusinessId: "biz_1",
        createdAt: new Date(nowMs - 5000).toISOString(),
        lastSeenAt: new Date(nowMs - 5000).toISOString(),
        expiresAt: new Date(nowMs + SESSION_IDLE_TTL_MS).toISOString(),
        createdAtMs: nowMs - 5000,
        lastSeenAtMs: nowMs - 5000,
        expiresAtMs: nowMs + SESSION_IDLE_TTL_MS,
        version: 1
      });

      const candidates1 = readUniqueSessionCookies({
        headers: { cookie: `finops_auth_sid=${validSecret}; finops_auth_sid=${staleSecret}` }
      });
      const candidates2 = readUniqueSessionCookies({
        headers: { cookie: `finops_auth_sid=${staleSecret}; finops_auth_sid=${validSecret}` }
      });
      const actor = { uid, business_id: "biz_1" };

      for (const candidates of [candidates1, candidates2]) {
        expect((await UniqueSessionService.claimSession(actor, candidates)).ok).toBe(true);
        expect((await UniqueSessionService.heartbeatSession(actor, candidates)).ok).toBe(true);
        expect((await UniqueSessionService.getSessionStatus(actor, candidates)).ownsSession).toBe(true);
        expect((await UniqueSessionService.verifyActiveUniqueSession(actor, candidates)).ok).toBe(true);
      }

      const wrongClaim = await UniqueSessionService.claimSession(actor, [staleSecret]);
      expect(wrongClaim.ok).toBe(false);
      expect((wrongClaim as any).httpStatus).toBe(409);

      const wrongVer = await UniqueSessionService.verifyActiveUniqueSession(actor, [staleSecret]);
      expect(wrongVer.ok).toBe(false);
      expect((wrongVer as any).httpStatus).toBe(401);

      const rel = await UniqueSessionService.releaseSession(actor, candidates2);
      expect(rel.ok).toBe(true);
      expect((rel as any).status).toBe("RELEASED");
    });
  });

  describe("F6 — Strict x-client-session-id Cookie Sanitization", () => {
    it("preserves safe IDs and replaces injection payloads with a 32-hex CSPRNG ID", () => {
      expect(sanitizeClientSessionCookieValue("sess_1234567890_abcdef")).toBe("sess_1234567890_abcdef");
      for (const bad of [
        "abc; Domain=evil.com; Path=/",
        "abc\r\nSet-Cookie: evil=1",
        "abc\nX-Injected: 1",
        "short",
        "a".repeat(200),
        "bad value with spaces",
        "quote\"test",
        undefined
      ]) {
        expect(sanitizeClientSessionCookieValue(bad)).toMatch(/^[0-9a-f]{32}$/);
      }
    });
  });

  describe("F7 — Hardened TrustedDeviceService MASTER_HEAD_TELLER Scope", () => {
    it("rejects missing profile, missing business_id, wrong business_id, empty allowlist, null binding branchId, and out-of-scope branches", async () => {
      const deviceSecret = `ftdd_${"a".repeat(64)}`;
      const devId = "dev_mht_01";
      mockStore.set(`${TRUSTED_DEVICES_COLLECTION}/${devId}`, {
        deviceId: devId,
        tokenHash: hashDeviceSecret(deviceSecret),
        label: "Laptop MHT",
        userAgentHint: null,
        status: "ACTIVE",
        createdAt: "2026-12-24T00:00:00Z",
        lastSeenAt: "2026-12-24T00:00:00Z"
      });
      mockStore.set(`${USER_DEVICE_BINDINGS_COLLECTION}/biz_1_uid_mht_${devId}`, {
        bindingId: `biz_1_uid_mht_${devId}`,
        business_id: "biz_1",
        uid: "uid_mht",
        deviceId: devId,
        branchId: "br_a",
        roleAtRequest: "MASTER_HEAD_TELLER",
        label: "Laptop MHT",
        status: "APPROVED",
        scope: "OPERATIONAL",
        requestedAt: "2026-12-24T00:00:00Z",
        version: 1
      });

      const mhtActor = {
        uid: "uid_mht",
        role: "MASTER_HEAD_TELLER",
        business_id: "biz_1",
        branch_id: "br_a", // Even if actor claim has branch_id, unverified profile MUST fail closed!
        isSuperAdmin: false
      };

      // 1. Missing users/{uid} profile -> FAIL CLOSED
      const noProfile = await TrustedDeviceService.verifyOperationalDevice(mhtActor, deviceSecret, {
        expectedBranchId: "br_a"
      });
      expect(noProfile.ok).toBe(false);
      expect((noProfile as any).code).toBe("DEVICE_BRANCH_SCOPE_REQUIRED");

      // 2. Profile without business_id -> FAIL CLOSED
      mockStore.set("users/uid_mht", {
        uid: "uid_mht",
        role: "MASTER_HEAD_TELLER",
        authorizedBranchIds: ["br_a"]
      });
      const noBiz = await TrustedDeviceService.verifyOperationalDevice(mhtActor, deviceSecret, {
        expectedBranchId: "br_a"
      });
      expect(noBiz.ok).toBe(false);
      expect((noBiz as any).code).toBe("DEVICE_BRANCH_SCOPE_REQUIRED");

      // 3. Profile with wrong business_id -> TENANT MISMATCH
      mockStore.set("users/uid_mht", {
        uid: "uid_mht",
        business_id: "biz_other",
        role: "MASTER_HEAD_TELLER",
        authorizedBranchIds: ["br_a"]
      });
      const wrongBiz = await TrustedDeviceService.verifyOperationalDevice(mhtActor, deviceSecret, {
        expectedBranchId: "br_a"
      });
      expect(wrongBiz.ok).toBe(false);
      expect((wrongBiz as any).code).toBe("DEVICE_TENANT_MISMATCH");

      // 4. Tenant-matched profile with empty allowlist -> SCOPE REQUIRED
      mockStore.set("users/uid_mht", {
        uid: "uid_mht",
        business_id: "biz_1",
        role: "MASTER_HEAD_TELLER"
      });
      const emptyList = await TrustedDeviceService.verifyOperationalDevice(mhtActor, deviceSecret, {
        expectedBranchId: "br_a"
      });
      expect(emptyList.ok).toBe(false);
      expect((emptyList as any).code).toBe("DEVICE_BRANCH_SCOPE_REQUIRED");

      // 5. Valid allowlist [br_a, br_b] -> br_a allowed, br_c denied
      mockStore.set("users/uid_mht", {
        uid: "uid_mht",
        business_id: "biz_1",
        role: "MASTER_HEAD_TELLER",
        authorizedBranchIds: ["br_a", "br_b"]
      });
      expect(
        (await TrustedDeviceService.verifyOperationalDevice(mhtActor, deviceSecret, { expectedBranchId: "br_a" })).ok
      ).toBe(true);
      const outOfScope = await TrustedDeviceService.verifyOperationalDevice(mhtActor, deviceSecret, {
        expectedBranchId: "br_c"
      });
      expect(outOfScope.ok).toBe(false);
      expect((outOfScope as any).code).toBe("DEVICE_BRANCH_MISMATCH");

      // 6. Binding with branchId: null when expectedBranchId is specified -> SCOPE REQUIRED
      mockStore.set(`${USER_DEVICE_BINDINGS_COLLECTION}/biz_1_uid_mht_${devId}`, {
        bindingId: `biz_1_uid_mht_${devId}`,
        business_id: "biz_1",
        uid: "uid_mht",
        deviceId: devId,
        branchId: null,
        roleAtRequest: "MASTER_HEAD_TELLER",
        label: "Laptop MHT",
        status: "APPROVED",
        scope: "OPERATIONAL",
        requestedAt: "2026-12-24T00:00:00Z",
        version: 1
      });
      const nullBinding = await TrustedDeviceService.verifyOperationalDevice(mhtActor, deviceSecret, {
        expectedBranchId: "br_a"
      });
      expect(nullBinding.ok).toBe(false);
      expect((nullBinding as any).code).toBe("DEVICE_BRANCH_SCOPE_REQUIRED");

      // 7. OWNER remains executive multi-branch
      mockStore.set(`${USER_DEVICE_BINDINGS_COLLECTION}/biz_1_uid_owner_${devId}`, {
        bindingId: `biz_1_uid_owner_${devId}`,
        business_id: "biz_1",
        uid: "uid_owner",
        deviceId: devId,
        branchId: "br_a",
        roleAtRequest: "OWNER",
        label: "Laptop Owner",
        status: "APPROVED",
        scope: "OPERATIONAL",
        requestedAt: "2026-12-24T00:00:00Z",
        version: 1
      });
      expect(
        (
          await TrustedDeviceService.verifyOperationalDevice(
            { uid: "uid_owner", role: "OWNER", business_id: "biz_1", isSuperAdmin: false },
            deviceSecret,
            { expectedBranchId: "br_z" }
          )
        ).ok
      ).toBe(true);
    });
  });

  describe("Express HTTP Integration (F1 OPTIONS, F3 stable multi-tab/concurrent CSRF, F6 Set-Cookie)", () => {
    it("supports handshake reuse across 2 tabs, heartbeat + subsequent mutations, concurrent POSTs, and blocks missing secret in prod", async () => {
      process.env.CSRF_HMAC_SECRET = "sec02b_http_test_secret_32_bytes_min";
      const app = await createApp();
      const server = app.listen(0);
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;

      try {
        // F1: Shared suffixes and spoofed origins get NO ACAO header on OPTIONS
        for (const badOrigin of [
          "https://evil-localhost.com",
          "https://evil-attacker.run.app",
          "https://evil-attacker.ai.studio",
          "https://evil-attacker.vercel.app"
        ]) {
          const badPreflight = await fetch(`${base}/api/health`, {
            method: "OPTIONS",
            headers: { Origin: badOrigin, "Access-Control-Request-Method": "POST" }
          });
          expect(badPreflight.headers.get("access-control-allow-origin")).toBeNull();
        }

        // F1: Allowed origin gets echoed ACAO header
        const goodPreflight = await fetch(`${base}/api/health`, {
          method: "OPTIONS",
          headers: { Origin: "https://finopsht.vercel.app", "Access-Control-Request-Method": "POST" }
        });
        expect(goodPreflight.headers.get("access-control-allow-origin")).toBe("https://finopsht.vercel.app");

        // F6: Malicious x-client-session-id does NOT inject into Set-Cookie
        const injRes = await fetch(`${base}/api/health`, {
          headers: { "x-client-session-id": "bad; Domain=evil.com; Evil=1" }
        });
        const setCookie = injRes.headers.get("set-cookie") || "";
        expect(setCookie).not.toContain("evil.com");
        expect(setCookie).not.toContain("Evil=1");
        expect(setCookie).toMatch(/finops_sess=[0-9a-f]{32};/);

        // F3: Tab 1 handshake
        const hs1 = await fetch(`${base}/api/auth/csrf-token`);
        expect(hs1.status).toBe(200);
        const hs1Json = (await hs1.json()) as { csrfToken: string; reused: boolean; expiresAt: string };
        expect(hs1Json.reused).toBe(false);
        expect(hs1Json.csrfToken.startsWith("v2.")).toBe(true);
        expect(hs1.headers.get("set-cookie") || "").toContain(`${CSRF_COOKIE_NAME}=`);
        expect(verifySignedCsrfToken(hs1Json.csrfToken, process.env)).toBe(true);

        // F3: Tab 2 handshake presenting Tab 1 cookie REUSES exact same token (no multi-tab invalidation!)
        const hs2 = await fetch(`${base}/api/auth/csrf-token`, {
          headers: { Cookie: `${CSRF_COOKIE_NAME}=${encodeURIComponent(hs1Json.csrfToken)}` }
        });
        const hs2Json = (await hs2.json()) as { csrfToken: string; reused: boolean };
        expect(hs2Json.reused).toBe(true);
        expect(hs2Json.csrfToken).toBe(hs1Json.csrfToken);

        const validHeaders = {
          "Content-Type": "application/json",
          Origin: "https://finopsht.vercel.app",
          Cookie: `finops_auth_sid=ftds_dummy; ${CSRF_COOKIE_NAME}=${encodeURIComponent(hs1Json.csrfToken)}`,
          "X-CSRF-Token": hs1Json.csrfToken
        };

        // F3: First mutation succeeds and does NOT overwrite the CSRF cookie
        const m1 = await fetch(`${base}/api/orchestrator`, {
          method: "POST",
          headers: validHeaders,
          body: JSON.stringify({ event: "MUTATION_1" })
        });
        expect(m1.status).toBe(200);
        expect(m1.headers.get("set-cookie") || "").not.toContain(`${CSRF_COOKIE_NAME}=`);

        // F3: 4 concurrent mutations all succeed with the exact same token (zero race conditions!)
        const concurrent = await Promise.all(
          [1, 2, 3, 4].map((i) =>
            fetch(`${base}/api/orchestrator`, {
              method: "POST",
              headers: validHeaders,
              body: JSON.stringify({ event: `CONCURRENT_${i}` })
            })
          )
        );
        for (const r of concurrent) {
          expect(r.status).toBe(200);
        }

        // F3: Forged header alongside valid cookie is strictly rejected 403
        const forgedRes = await fetch(`${base}/api/orchestrator`, {
          method: "POST",
          headers: { ...validHeaders, "X-CSRF-Token": "forged_arbitrary_token" },
          body: JSON.stringify({ event: "FORGED" })
        });
        expect(forgedRes.status).toBe(403);

        // F3: Missing CSRF_HMAC_SECRET in Production fails closed 503 on handshake
        process.env.NODE_ENV = "production";
        delete process.env.CSRF_HMAC_SECRET;
        const failHs = await fetch(`${base}/api/auth/csrf-token`);
        expect(failHs.status).toBe(503);
        const failJson = (await failHs.json()) as { code: string };
        expect(failJson.code).toBe("CSRF_CONFIG_ERROR");

        // Ensure TTL constant sanity check
        expect(CSRF_COOKIE_MAX_AGE_SECONDS).toBe(12 * 60 * 60);
      } finally {
        server.close();
      }
    });
  });
});
