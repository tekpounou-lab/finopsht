import { describe, it, expect, vi } from "vitest";
import {
  EMAIL_VERIFICATION_MAX_RESENDS,
  EMAIL_VERIFICATION_RESEND_COOLDOWN_MS,
  canResendVerificationEmail,
  shouldRequireEmailVerification,
  verifyAndReloadEmailState,
} from "../../../services/auth/emailVerificationGate";

describe("G1-02 — Email Verification Gate (Manual Email/Password & @icloud.com Signup)", () => {
  it("requires email verification when emailVerified is false or missing (fail-closed)", () => {
    expect(shouldRequireEmailVerification({ uid: "u-icloud", email: "user@icloud.com", emailVerified: false })).toBe(true);
    expect(shouldRequireEmailVerification({ uid: "u-icloud", email: "user@icloud.com", emailVerified: undefined })).toBe(true);
    expect(shouldRequireEmailVerification({ uid: "u-icloud", email: "user@icloud.com", emailVerified: true })).toBe(false);
    expect(shouldRequireEmailVerification(null)).toBe(false);
  });

  it("enforces resend cooldown and max attempt limit", () => {
    const t0 = 1_700_000_000_000;
    expect(canResendVerificationEmail(null, 0, t0)).toEqual({ allowed: true, remainingSeconds: 0 });

    const blockedCooldown = canResendVerificationEmail(t0, 1, t0 + 15_000);
    expect(blockedCooldown.allowed).toBe(false);
    expect(blockedCooldown.reason).toBe("COOLDOWN");
    expect(blockedCooldown.remainingSeconds).toBe(45);

    const allowedAfterCooldown = canResendVerificationEmail(t0, 1, t0 + EMAIL_VERIFICATION_RESEND_COOLDOWN_MS);
    expect(allowedAfterCooldown.allowed).toBe(true);

    const blockedMax = canResendVerificationEmail(t0, EMAIL_VERIFICATION_MAX_RESENDS, t0 + 999_999);
    expect(blockedMax.allowed).toBe(false);
    expect(blockedMax.reason).toBe("MAX_ATTEMPTS");
  });

  it("reloads Firebase Auth user state and forces JWT refresh only once verified", async () => {
    const user = {
      uid: "u-icloud-1",
      email: "staff@icloud.com",
      emailVerified: false,
      reload: vi.fn(async function (this: any) {
        this.emailVerified = true;
      }),
      getIdToken: vi.fn(async () => "fresh-verified-jwt"),
    };

    const res = await verifyAndReloadEmailState(user);
    expect(res.verified).toBe(true);
    expect(user.reload).toHaveBeenCalledTimes(1);
    expect(user.getIdToken).toHaveBeenCalledWith(true);
  });

  it("does not force token refresh or pass gate when reload still returns emailVerified=false", async () => {
    const user = {
      uid: "u-icloud-2",
      email: "unverified@icloud.com",
      emailVerified: false,
      reload: vi.fn(async () => undefined),
      getIdToken: vi.fn(async () => "token"),
    };

    const res = await verifyAndReloadEmailState(user);
    expect(res.verified).toBe(false);
    expect(user.reload).toHaveBeenCalledTimes(1);
    expect(user.getIdToken).not.toHaveBeenCalled();
  });
});
