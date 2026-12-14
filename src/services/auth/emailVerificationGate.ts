/**
 * FINOPS ERP — G1-02 EMAIL VERIFICATION GATE (PURE DOMAIN HELPER)
 *
 * Enforces email verification before invitation acceptance on manual Email/Password
 * registrations (including @icloud.com addresses) without weakening server-side checks.
 */

export const EMAIL_VERIFICATION_RESEND_COOLDOWN_MS = 60_000;
export const EMAIL_VERIFICATION_MAX_RESENDS = 5;

export interface VerificationUserLike {
  uid?: string;
  email?: string | null;
  emailVerified?: boolean | null;
  reload?: () => Promise<void>;
  getIdToken?: (forceRefresh?: boolean) => Promise<string>;
}

/**
 * Fail-closed check: any authenticated user whose emailVerified is not strictly true
 * must complete email verification before proceeding to invitation acceptance.
 */
export function shouldRequireEmailVerification(user: VerificationUserLike | null | undefined): boolean {
  if (!user) return false;
  return user.emailVerified !== true;
}

export interface ResendGuardResult {
  allowed: boolean;
  remainingSeconds: number;
  reason?: "COOLDOWN" | "MAX_ATTEMPTS";
}

/**
 * Enforces resend throttling (60s cooldown + max 5 attempts per session) to prevent abuse
 * and Firebase auth/too-many-requests errors.
 */
export function canResendVerificationEmail(
  lastSentAtMs: number | null,
  attemptCount: number,
  nowMs: number = Date.now()
): ResendGuardResult {
  if (attemptCount >= EMAIL_VERIFICATION_MAX_RESENDS) {
    return { allowed: false, remainingSeconds: 0, reason: "MAX_ATTEMPTS" };
  }
  if (typeof lastSentAtMs === "number" && lastSentAtMs > 0) {
    const elapsed = nowMs - lastSentAtMs;
    if (elapsed < EMAIL_VERIFICATION_RESEND_COOLDOWN_MS) {
      const remainingSeconds = Math.max(
        1,
        Math.ceil((EMAIL_VERIFICATION_RESEND_COOLDOWN_MS - elapsed) / 1000)
      );
      return { allowed: false, remainingSeconds, reason: "COOLDOWN" };
    }
  }
  return { allowed: true, remainingSeconds: 0 };
}

/**
 * Reloads Firebase Auth user state from server and forces JWT token refresh once verified
 * so backend endpoints receive `email_verified: true` immediately.
 */
export async function verifyAndReloadEmailState(
  user: VerificationUserLike | null | undefined
): Promise<{ verified: boolean }> {
  if (!user || typeof user.reload !== "function") {
    return { verified: false };
  }
  await user.reload();
  if (user.emailVerified === true) {
    if (typeof user.getIdToken === "function") {
      await user.getIdToken(true);
    }
    return { verified: true };
  }
  return { verified: false };
}
