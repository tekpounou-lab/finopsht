import { FinopsException } from "../modules/runtime/FinopsException";

export type BackendErrorCategory =
  | "CREDENTIALS_UNAVAILABLE"
  | "FIREBASE_ADMIN_INIT_ERROR"
  | "WIF_FAILURE"
  | "PERMISSION_DENIED"
  | "RESOURCE_EXHAUSTED"
  | "NETWORK_ERROR"
  | "BUSINESS_ERROR"
  | "UNKNOWN_ERROR";

export interface ClassifiedBackendError {
  category: BackendErrorCategory;
  code: string;
  httpStatus: number;
  message: string;
  sanitizedLogDetail: string;
  isInfrastructureError: boolean;
}

const WIF_FAILURE_CODES = [
  "VERCEL_WIF_OIDC_UNAVAILABLE",
  "VERCEL_WIF_TOKEN_EXCHANGE_FAILED",
  "VERCEL_WIF_TOKEN_ERROR",
  "FIREBASE_ADMIN_INVALID_WIF_CONFIG"
] as const;

const CREDENTIALS_UNAVAILABLE_CODES = [
  "FIREBASE_ADMIN_NOT_CONFIGURED",
  "FIREBASE_ADMIN_INCOMPLETE_ENV"
] as const;

const ADMIN_INIT_ERROR_CODES = [
  "FIREBASE_ADMIN_INVALID_KEY_FORMAT",
  "FIREBASE_ADMIN_INVALID_SERVICE_ACCOUNT_KEY",
  "FIREBASE_ADMIN_PROJECT_MISMATCH",
  "FIREBASE_ADMIN_EMULATOR_HOST_MISSING",
  "FIREBASE_ADMIN_EMULATOR_HOST_INVALID",
  "FIREBASE_ADMIN_EMULATOR_PROJECT_REQUIRED",
  "FIREBASE_ADMIN_EMULATOR_PRODUCTION_PROJECT_FORBIDDEN",
  "FIREBASE_ADMIN_EMULATOR_STATE_CONFLICT",
  "ADC_INITIALIZATION_FAILED",
  "FIRESTORE_DATABASE_ID_REQUIRED"
] as const;

/**
 * Redacts private keys, bearer tokens, JWT/OIDC payloads, and URL credential params
 * so logs and sanitized error payloads never leak sensitive material.
 */
export function sanitizeErrorMessageForLogs(raw: unknown): string {
  let str = typeof raw === "string" ? raw : String((raw as any)?.message || raw || "");
  if (!str) return "unknown";

  // Strip firebase-admin's 157-char wrapper prefix so actionable WIF / GCP causes stay visible in logs
  const adminPrefix =
    /^Credential implementation provided to initializeApp\(\) via the "credential" property failed to fetch a valid Google OAuth2 access token with the following error:\s*"?/i;
  if (adminPrefix.test(str)) {
    str = str.replace(adminPrefix, "");
    str = str.replace(/"\.\s*(There are two likely causes:[\s\S]*)?$/i, "").trim();
  }

  return str
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED_TOKEN]")
    .replace(/\bya29\.[A-Za-z0-9\-._~+/=]{6,}/g, "[REDACTED_GCP_TOKEN]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,2}/g, "[REDACTED_JWT]")
    .replace(/(token|secret|private_key|password|oidc|access_token)=([^\s&"']+)/gi, "$1=[REDACTED]")
    .slice(0, 400);
}

/**
 * Classifies server / Firebase Admin / WIF / Firestore runtime errors into structured,
 * non-leaking categories and HTTP statuses without weakening Fail-Closed enforcement.
 */
export function classifyFirebaseBackendError(
  err: unknown,
  options?: {
    quotaHttpStatus?: number;
    contextLabel?: string;
  }
): ClassifiedBackendError {
  const quotaStatus = options?.quotaHttpStatus ?? 503;
  const rawCode = (err as any)?.code;
  const codeStr = typeof rawCode === "string" ? rawCode.trim() : typeof rawCode === "number" ? String(rawCode) : "";
  const lowerCode = codeStr.toLowerCase();
  const rawMessage = typeof (err as any)?.message === "string" ? (err as any).message : String(err || "");
  const lowerMsg = rawMessage.toLowerCase();
  const sanitizedLogDetail = sanitizeErrorMessageForLogs(rawMessage);

  // 1. WIF / Vercel OIDC Federation failures
  const matchedWifCode = WIF_FAILURE_CODES.find(
    (c) => rawMessage.includes(c) || codeStr === c
  );
  if (
    matchedWifCode ||
    lowerMsg.includes("iamcredentials.googleapis.com") ||
    lowerMsg.includes("sts.googleapis.com") ||
    lowerMsg.includes("workloadidentitypools") ||
    lowerMsg.includes("workload identity") ||
    lowerMsg.includes("vercel oidc") ||
    lowerMsg.includes("oidc token") ||
    lowerMsg.includes("external_account") ||
    lowerCode === "wif_auth_failed"
  ) {
    return {
      category: "WIF_FAILURE",
      code: matchedWifCode || "WIF_AUTH_FAILED",
      httpStatus: 503,
      message:
        "L'authentification fédérée Workload Identity Federation (WIF) vers Google Cloud / Firestore Admin a échoué ou est indisponible dans cet environnement.",
      sanitizedLogDetail,
      isInfrastructureError: true
    };
  }

  // 2. Missing / unconfigured Firebase Admin credentials
  const matchedCredCode = CREDENTIALS_UNAVAILABLE_CODES.find(
    (c) => rawMessage.includes(c) || codeStr === c
  );
  if (
    matchedCredCode ||
    lowerMsg.includes("could not load the default credentials") ||
    lowerMsg.includes("unable to detect a project id in the current environment") ||
    lowerCode === "firebase_admin_credentials_unavailable"
  ) {
    return {
      category: "CREDENTIALS_UNAVAILABLE",
      code:
        matchedCredCode && matchedCredCode !== "FIREBASE_ADMIN_NOT_CONFIGURED"
          ? matchedCredCode
          : "FIREBASE_ADMIN_CREDENTIALS_UNAVAILABLE",
      httpStatus: 503,
      message:
        "Les identifiants Firebase Admin SDK sont absents ou indisponibles dans cet environnement d'exécution.",
      sanitizedLogDetail,
      isInfrastructureError: true
    };
  }

  // 3. Firebase Admin SDK initialization errors
  const matchedInitCode = ADMIN_INIT_ERROR_CODES.find(
    (c) => rawMessage.includes(c) || codeStr === c
  );
  if (
    matchedInitCode ||
    lowerCode === "app/no-app" ||
    lowerCode === "app/invalid-credential" ||
    lowerMsg.includes("decoder routines") ||
    lowerCode === "firebase_admin_init_error"
  ) {
    return {
      category: "FIREBASE_ADMIN_INIT_ERROR",
      code: matchedInitCode || "FIREBASE_ADMIN_INIT_ERROR",
      httpStatus: 503,
      message:
        "Erreur d'initialisation du SDK Firebase Admin ou de la base Firestore nommée.",
      sanitizedLogDetail,
      isInfrastructureError: true
    };
  }

  // 4. Firestore quota / resource exhaustion (gRPC 8 / resource-exhausted)
  if (
    lowerCode === "8" ||
    lowerCode === "resource-exhausted" ||
    lowerCode === "resource_exhausted" ||
    lowerCode === "firestore_quota_exceeded" ||
    lowerMsg.includes("resource-exhausted") ||
    lowerMsg.includes("resource_exhausted") ||
    lowerMsg.includes("quota exceeded") ||
    lowerMsg.includes("quota limit") ||
    lowerMsg.includes("too many requests")
  ) {
    return {
      category: "RESOURCE_EXHAUSTED",
      code: "FIRESTORE_QUOTA_EXCEEDED",
      httpStatus: quotaStatus,
      message:
        "Quota Firestore dépassé (resource-exhausted). Opération bloquée par sécurité (fail-closed).",
      sanitizedLogDetail,
      isInfrastructureError: true
    };
  }

  // 5. Firestore IAM / permission denied (gRPC 7 / permission-denied)
  if (
    lowerCode === "7" ||
    lowerCode === "permission-denied" ||
    lowerCode === "permission_denied" ||
    lowerCode === "firestore_permission_denied" ||
    lowerMsg.includes("permission_denied") ||
    lowerMsg.includes("permission-denied") ||
    lowerMsg.includes("missing or insufficient permissions") ||
    lowerMsg.includes("caller does not have permission")
  ) {
    return {
      category: "PERMISSION_DENIED",
      code: "FIRESTORE_PERMISSION_DENIED",
      httpStatus: 503,
      message:
        "Accès Firestore Admin refusé (PERMISSION_DENIED : droits IAM du compte d'exécution insuffisants pour la base Firestore cible).",
      sanitizedLogDetail,
      isInfrastructureError: true
    };
  }

  // 6. Network / transport / deadline errors
  if (
    lowerCode === "14" ||
    lowerCode === "4" ||
    lowerCode === "unavailable" ||
    lowerCode === "deadline-exceeded" ||
    lowerCode === "deadline_exceeded" ||
    lowerCode === "econnreset" ||
    lowerCode === "etimedout" ||
    lowerCode === "enotfound" ||
    lowerCode === "econnrefused" ||
    lowerCode === "eai_again" ||
    lowerCode === "network_unavailable" ||
    lowerMsg.includes("econnreset") ||
    lowerMsg.includes("etimedout") ||
    lowerMsg.includes("enotfound") ||
    lowerMsg.includes("econnrefused") ||
    lowerMsg.includes("fetch failed") ||
    lowerMsg.includes("socket hang up") ||
    lowerMsg.includes("deadline exceeded") ||
    lowerMsg.includes("14 unavailable") ||
    lowerMsg.includes("service unavailable")
  ) {
    return {
      category: "NETWORK_ERROR",
      code: "NETWORK_UNAVAILABLE",
      httpStatus: 503,
      message:
        "Erreur réseau ou service Google Cloud / Firestore temporairement injoignable.",
      sanitizedLogDetail,
      isInfrastructureError: true
    };
  }

  // 7. Business / Domain FinopsException
  if (err instanceof FinopsException) {
    return {
      category: "BUSINESS_ERROR",
      code: err.code || "BUSINESS_ERROR",
      httpStatus: 400,
      message: err.message,
      sanitizedLogDetail,
      isInfrastructureError: false
    };
  }

  // 8. Unclassified runtime failure
  const ctx = options?.contextLabel ? `${options.contextLabel} : ` : "";
  return {
    category: "UNKNOWN_ERROR",
    code: codeStr && !/^\d+$/.test(codeStr) ? codeStr : "INTERNAL_BACKEND_ERROR",
    httpStatus: 500,
    message: `${ctx}${sanitizedLogDetail || "Erreur interne inattendue."}`,
    sanitizedLogDetail,
    isInfrastructureError: false
  };
}

export function isInfrastructureBackendError(err: unknown): boolean {
  return classifyFirebaseBackendError(err).isInfrastructureError;
}
