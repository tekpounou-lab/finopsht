import { LogSanitizer } from "../../../services/security/LogSanitizer";
import { FinopsException } from "../../../modules/runtime/FinopsException";

const MIN_HMAC_SECRET_LENGTH = 32;

const SENSITIVE_KEY_PATTERN =
  /^(token|idtoken|access_token|refresh_token|cookie|authorization|secret|password|privatekey|apikey)$/i;

function stripSensitiveFields(input: unknown): unknown {
  if (Array.isArray(input)) {
    return input.map(stripSensitiveFields);
  }
  if (input && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = stripSensitiveFields(val);
      }
    }
    return LogSanitizer.sanitizeArgs([out])[0];
  }
  return typeof input === "string" ? LogSanitizer.sanitizeString(input) : input;
}

export interface FinancialAuditEventInput {
  businessId: string;
  actorUid: string;
  actorRole: string;
  action: string;
  referenceId: string;
  status: "SUCCESS" | "REFUSED" | "FAILED";
  details: string;
  requestFingerprint?: string;
  timestampUtc?: string;
  beforeState?: Record<string, any> | null;
  afterState?: Record<string, any> | null;
}

export interface HmacCryptoProvider {
  subtle?: SubtleCrypto;
}

/**
 * FINOPS ERP — P0-1 Module E: Server-Authoritative Financial Audit Service.
 * Fail-closed HMAC-SHA256 V2 signing:
 * - No hardcoded fallback secret.
 * - No 32-bit weak fallback hash.
 * - Never logs or exposes secrets.
 */
export class FinancialAuditService {
  public static resolveStrictServerHmacSecret(
    businessId: string,
    env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {}
  ): string {
    const masterSecret = (
      env.FORENSIC_HMAC_SECRET_V2 ||
      env.FORENSIC_HMAC_SECRET ||
      ""
    ).trim();

    if (!masterSecret) {
      throw new FinopsException(
        "FORENSIC_SECRET_MISSING",
        "Configuration de sécurité audit manquante : FORENSIC_HMAC_SECRET_V2 requis côté serveur."
      );
    }

    if (masterSecret.length < MIN_HMAC_SECRET_LENGTH) {
      throw new FinopsException(
        "FORENSIC_SECRET_TOO_SHORT",
        `La clé HMAC serveur doit contenir au moins ${MIN_HMAC_SECRET_LENGTH} caractères.`
      );
    }

    return `${masterSecret}_${businessId.trim() || "DEFAULT"}`;
  }

  public static isLegacyWeakSignature(signature: unknown): boolean {
    return typeof signature === "string" && signature.startsWith("HMAC_SEAL_");
  }

  public static async computeStrictHmacV2(
    data: Record<string, any>,
    secretKey: string,
    cryptoProvider: HmacCryptoProvider | undefined =
      typeof globalThis !== "undefined" ? globalThis.crypto : undefined
  ): Promise<string> {
    if (!cryptoProvider?.subtle || typeof cryptoProvider.subtle.importKey !== "function" || typeof cryptoProvider.subtle.sign !== "function") {
      throw new FinopsException(
        "FORENSIC_CRYPTO_UNAVAILABLE",
        "API cryptographique WebCrypto (subtle) indisponible pour la signature HMAC V2."
      );
    }

    const sortedKeys = Object.keys(data).sort();
    const canonicalObj: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      canonicalObj[k] = data[k];
    }
    const jsonStr = JSON.stringify(canonicalObj);
    const encoder = new TextEncoder();

    try {
      const cryptoKey = await cryptoProvider.subtle.importKey(
        "raw",
        encoder.encode(secretKey),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const signatureBuffer = await cryptoProvider.subtle.sign(
        "HMAC",
        cryptoKey,
        encoder.encode(jsonStr)
      );
      return Array.from(new Uint8Array(signatureBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch {
      throw new FinopsException(
        "FORENSIC_SIGNING_FAILED",
        "Échec de génération de la signature cryptographique HMAC V2."
      );
    }
  }

  public static async buildSignedRecord(
    input: FinancialAuditEventInput,
    options?: {
      env?: Record<string, string | undefined>;
      cryptoProvider?: HmacCryptoProvider;
    }
  ): Promise<Record<string, any>> {
    const timestampUtc = input.timestampUtc || new Date().toISOString();
    const id = `flog_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const correlationId = `corr_${input.action.toLowerCase()}_${input.referenceId}_${Date.now()}`;

    const secretKey = this.resolveStrictServerHmacSecret(
      input.businessId,
      options?.env
    );

    const sanitizedBefore = input.beforeState
      ? (stripSensitiveFields(input.beforeState) as Record<string, any>)
      : null;
    const sanitizedAfter = input.afterState
      ? (stripSensitiveFields(input.afterState) as Record<string, any>)
      : null;

    const payloadToSign = {
      id,
      business_id: input.businessId,
      action: input.action,
      actorId: input.actorUid,
      actorRole: input.actorRole,
      referenceId: input.referenceId,
      status: input.status,
      timestamp: timestampUtc,
      details: LogSanitizer.sanitizeString(input.details),
      requestFingerprint: input.requestFingerprint || null,
      beforeState: sanitizedBefore,
      afterState: sanitizedAfter,
      keyVersion: "v2_server"
    };

    const signature = await this.computeStrictHmacV2(
      payloadToSign,
      secretKey,
      options?.cryptoProvider
    );

    return {
      ...payloadToSign,
      correlationId,
      signature
    };
  }
}
