import crypto from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BadgeAdminService,
  computeBadgeHmacSignature,
  getBadgeHmacSecret,
  isValidBadgeNonce,
  verifyBadgeHmacSignature
} from "../../../domains/staff/services/BadgeAdminService";

const VALID_HEX_64_A =
  "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const VALID_HEX_64_B =
  "4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a";
const VALID_BASE64_32B = crypto.randomBytes(32).toString("base64");
const VALID_UTF8_32B = "FinopsBadgeKey!2026#HmacSha256$9xQ7mW2pL";

const SAMPLE_NONCE = "0123456789abcdef0123456789abcdef";
const SAMPLE_ISSUED_AT = "2026-12-15T14:00:00.000Z";
const SAMPLE_EXPIRES_FUTURE = "2027-12-15T14:00:00.000Z";
const SAMPLE_EXPIRES_PAST = "2025-01-01T00:00:00.000Z";

function makeSampleBadge(overrides: Record<string, any> = {}) {
  const base = {
    id: "bdg_gate13b_01",
    employeeId: "emp_gate13b_01",
    business_id: "biz_gate13b",
    branchId: "br_gate13b",
    role: "EMPLOYEE",
    nonce: SAMPLE_NONCE,
    issuedAt: SAMPLE_ISSUED_AT,
    expiresAt: SAMPLE_EXPIRES_FUTURE,
    securityVersion: 2,
    status: "ACTIVE",
    ...overrides
  };
  return base;
}

describe("Gate 13B — Badge HMAC-SHA256 Cryptographic Security Hardening", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const trackedKeys = [
    "BADGE_HMAC_SECRET",
    "SESSION_SECRET",
    "CSRF_SECRET",
    "FORENSIC_HMAC_SECRET_V2",
    "NODE_ENV",
    "VERCEL",
    "VERCEL_ENV"
  ];

  beforeEach(() => {
    for (const k of trackedKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    vi.restoreAllMocks();
  });

  afterEach(() => {
    for (const k of trackedKeys) {
      if (savedEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedEnv[k];
      }
    }
    vi.restoreAllMocks();
  });

  it("signs and verifies HMAC-SHA256 with a valid 32-byte entropy BADGE_HMAC_SECRET (hex, base64, utf8)", () => {
    for (const secret of [VALID_HEX_64_A, VALID_BASE64_32B, VALID_UTF8_32B]) {
      process.env.BADGE_HMAC_SECRET = secret;
      process.env.NODE_ENV = "production";

      expect(getBadgeHmacSecret()).toBe(secret);

      const badge = makeSampleBadge();
      const sig = computeBadgeHmacSignature({
        badgeId: badge.id,
        employeeId: badge.employeeId,
        businessId: badge.business_id,
        branchId: badge.branchId,
        role: badge.role,
        nonce: badge.nonce,
        issuedAt: badge.issuedAt
      });

      expect(sig).toMatch(/^hmac_[0-9a-f]{64}$/);
      expect(verifyBadgeHmacSignature({ ...badge, signature: sig }, sig)).toBe(true);
    }
  });

  it("fails closed in production when BADGE_HMAC_SECRET is absent (no ephemeral secret)", () => {
    process.env.NODE_ENV = "production";
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";

    expect(() => getBadgeHmacSecret()).toThrowError(/BADGE_HMAC_SECRET/);
    try {
      getBadgeHmacSecret();
      expect.unreachable("Expected FinopsException");
    } catch (err: any) {
      expect(err.code).toBe("BADGE_HMAC_SECRET_MISSING");
    }

    expect(() =>
      computeBadgeHmacSignature({
        badgeId: "bdg_1",
        employeeId: "emp_1",
        businessId: "biz_1",
        branchId: "br_1",
        role: "EMPLOYEE",
        nonce: SAMPLE_NONCE,
        issuedAt: SAMPLE_ISSUED_AT
      })
    ).toThrowError(/BADGE_HMAC_SECRET/);
  });

  it("rejects invalid or low-entropy BADGE_HMAC_SECRET values without leaking the secret", () => {
    process.env.NODE_ENV = "production";
    const invalidSecrets = [
      "",
      "   ",
      "too-short-secret-16ch",
      "0123456789abcdef0123456789abcdef", // 32 hex chars = only 16 bytes (128 bits)
      crypto.randomBytes(16).toString("base64"), // 16 bytes base64
      "a".repeat(64), // trivial repeated char
      "ab".repeat(32), // only 2 distinct chars
      "changeme_1234567890abcdef1234567890abcdef", // placeholder pattern
      "invalid secret with spaces 1234567890abcdef1234567890"
    ];

    for (const bad of invalidSecrets) {
      process.env.BADGE_HMAC_SECRET = bad;
      try {
        getBadgeHmacSecret();
        expect.unreachable(`Expected rejection for invalid secret`);
      } catch (err: any) {
        expect(["BADGE_HMAC_SECRET_MISSING", "BADGE_HMAC_SECRET_INVALID"]).toContain(err.code);
        if (bad.trim().length > 0) {
          expect(String(err.message)).not.toContain(bad.trim());
        }
      }
    }
  });

  it("never falls back to SESSION_SECRET alone", () => {
    process.env.NODE_ENV = "production";
    process.env.SESSION_SECRET = VALID_HEX_64_A;

    try {
      getBadgeHmacSecret();
      expect.unreachable("SESSION_SECRET must not be accepted as fallback");
    } catch (err: any) {
      expect(err.code).toBe("BADGE_HMAC_SECRET_MISSING");
    }
  });

  it("never falls back to CSRF_SECRET alone", () => {
    process.env.NODE_ENV = "production";
    process.env.CSRF_SECRET = VALID_HEX_64_A;

    try {
      getBadgeHmacSecret();
      expect.unreachable("CSRF_SECRET must not be accepted as fallback");
    } catch (err: any) {
      expect(err.code).toBe("BADGE_HMAC_SECRET_MISSING");
    }
  });

  it("keeps FORENSIC_HMAC_SECRET_V2 completely independent (no fallback)", () => {
    process.env.NODE_ENV = "production";
    process.env.FORENSIC_HMAC_SECRET_V2 = VALID_HEX_64_A;

    try {
      getBadgeHmacSecret();
      expect.unreachable("FORENSIC_HMAC_SECRET_V2 must not be used for badge signing");
    } catch (err: any) {
      expect(err.code).toBe("BADGE_HMAC_SECRET_MISSING");
    }
  });

  it("rejects signature when verified with a different BADGE_HMAC_SECRET (no DB-signature bypass)", () => {
    process.env.BADGE_HMAC_SECRET = VALID_HEX_64_A;
    const badge = makeSampleBadge();
    const sigA = computeBadgeHmacSignature({
      badgeId: badge.id,
      employeeId: badge.employeeId,
      businessId: badge.business_id,
      branchId: badge.branchId,
      role: badge.role,
      nonce: badge.nonce,
      issuedAt: badge.issuedAt
    });

    // Even when DB record carries sigA as badge.signature, switching to secret B MUST reject!
    process.env.BADGE_HMAC_SECRET = VALID_HEX_64_B;
    expect(verifyBadgeHmacSignature({ ...badge, signature: sigA }, sigA)).toBe(false);
  });

  it("rejects altered, truncated, or forged signatures", () => {
    process.env.BADGE_HMAC_SECRET = VALID_HEX_64_A;
    const badge = makeSampleBadge();
    const sig = computeBadgeHmacSignature({
      badgeId: badge.id,
      employeeId: badge.employeeId,
      businessId: badge.business_id,
      branchId: badge.branchId,
      role: badge.role,
      nonce: badge.nonce,
      issuedAt: badge.issuedAt
    });
    const storedBadge = { ...badge, signature: sig };

    const lastChar = sig.slice(-1);
    const flippedLast = lastChar === "a" ? "b" : "a";
    const alteredSig = sig.slice(0, -1) + flippedLast;

    expect(verifyBadgeHmacSignature(storedBadge, alteredSig)).toBe(false);
    expect(verifyBadgeHmacSignature(storedBadge, sig.slice(0, -2))).toBe(false);
    expect(verifyBadgeHmacSignature(storedBadge, "")).toBe(false);
    expect(verifyBadgeHmacSignature(storedBadge, "hmac_" + "0".repeat(64))).toBe(false);
  });

  it("rejects invalid/missing nonce (no v2->v1 downgrade) and expired badges via verifyBadgePayload", async () => {
    process.env.BADGE_HMAC_SECRET = VALID_HEX_64_A;
    const badge = makeSampleBadge();
    const sig = computeBadgeHmacSignature({
      badgeId: badge.id,
      employeeId: badge.employeeId,
      businessId: badge.business_id,
      branchId: badge.branchId,
      role: badge.role,
      nonce: badge.nonce,
      issuedAt: badge.issuedAt
    });

    expect(isValidBadgeNonce(SAMPLE_NONCE)).toBe(true);
    expect(isValidBadgeNonce("")).toBe(false);
    expect(isValidBadgeNonce("short_nonce")).toBe(false);
    expect(isValidBadgeNonce("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")).toBe(false);

    // Missing or malformed nonce on securityVersion 2 MUST fail even if stored signature matches
    expect(verifyBadgeHmacSignature({ ...badge, nonce: "", signature: sig }, sig)).toBe(false);
    expect(verifyBadgeHmacSignature({ ...badge, nonce: "bad", signature: sig }, sig)).toBe(false);
    expect(verifyBadgeHmacSignature({ ...badge, issuedAt: "not-a-date", signature: sig }, sig)).toBe(false);

    // Expired badge MUST be rejected explicitly with BADGE_EXPIRED by verifyBadgePayload
    const expiredBadge = { ...badge, expiresAt: SAMPLE_EXPIRES_PAST, signature: sig };
    const mockAdminDb = {
      collection: () => ({
        doc: () => ({
          get: async () => ({
            id: expiredBadge.id,
            exists: true,
            data: () => expiredBadge
          })
        })
      })
    };
    const res = await BadgeAdminService.verifyBadgePayload({
      adminDb: mockAdminDb,
      actor: {
        uid: "owner_1",
        role: "OWNER",
        business_id: badge.business_id,
        isSuperAdmin: false
      } as any,
      badgeId: expiredBadge.id,
      signature: sig,
      businessId: badge.business_id
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe("BADGE_EXPIRED");
  });

  it("uses crypto.timingSafeEqual during verification", () => {
    process.env.BADGE_HMAC_SECRET = VALID_HEX_64_A;
    const spy = vi.spyOn(crypto, "timingSafeEqual");

    const badge = makeSampleBadge();
    const sig = computeBadgeHmacSignature({
      badgeId: badge.id,
      employeeId: badge.employeeId,
      businessId: badge.business_id,
      branchId: badge.branchId,
      role: badge.role,
      nonce: badge.nonce,
      issuedAt: badge.issuedAt
    });

    expect(verifyBadgeHmacSignature({ ...badge, signature: sig }, sig)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
