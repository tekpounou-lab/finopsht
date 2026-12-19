export const DEFAULT_BUSINESS_CURRENCY = "HTG" as const;
export const DEFAULT_BUSINESS_TIMEZONE = "America/Port-au-Prince" as const;

export interface BusinessSettingsDefaultsInput {
  currency?: string | null;
  timezone?: string | null;
}

export interface ResolvedBusinessSettingsDefaults {
  currency: string;
  timezone: string;
}

const SUPPORTED_CURRENCIES = new Set(["HTG", "USD", "CAD", "EUR", "DOP"]);

/**
 * Resolves canonical Haiti business settings defaults while preserving valid explicit user selections.
 * Never silently reintroduces USD or UTC when no explicit choice was made.
 */
export function resolveBusinessSettingsDefaults(
  options?: BusinessSettingsDefaultsInput | null
): ResolvedBusinessSettingsDefaults {
  const rawCurrency = typeof options?.currency === "string" ? options.currency.trim().toUpperCase() : "";
  const currency = SUPPORTED_CURRENCIES.has(rawCurrency) ? rawCurrency : DEFAULT_BUSINESS_CURRENCY;

  const rawTimezone = typeof options?.timezone === "string" ? options.timezone.trim() : "";
  const timezone = rawTimezone.length > 0 ? rawTimezone : DEFAULT_BUSINESS_TIMEZONE;

  return { currency, timezone };
}

/**
 * HTTP statuses from POST /api/provisioning/create-business that represent
 * authoritative server refusals or validation failures.
 * Client-side fallback MUST NEVER run for these statuses.
 */
export function isNonRetryableProvisioningStatus(status: number): boolean {
  return status >= 400 && status < 500;
}

/**
 * Parses a server provisioning error response into an explicit user-facing Error
 * preserving the canonical error code (e.g. BUSINESS_ALREADY_EXISTS, USER_ALREADY_BOUND_TO_TENANT).
 */
export function buildProvisioningErrorFromResponse(status: number, bodyText: string): Error {
  let code = "";
  let message = "";

  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText);
      if (parsed && typeof parsed === "object") {
        code = String(parsed.code || parsed.error || "").trim();
        message = String(parsed.message || "").trim();
      }
    } catch {
      // Non-JSON error body; keep status-based fallback message without exposing raw HTML/stack traces
    }
  }

  const friendlyByCode: Record<string, string> = {
    BUSINESS_ALREADY_EXISTS:
      "Une entreprise existe déjà pour ce compte. Actualisez votre espace pour y accéder.",
    USER_ALREADY_BOUND_TO_TENANT:
      "Ce compte est déjà rattaché à une autre entreprise et ne peut pas en créer une seconde.",
    TENANT_OVERWRITE_FORBIDDEN:
      "Action refusée : cet identifiant d'entreprise appartient déjà à un autre compte.",
    IDENTITY_SPOOFING_DETECTED:
      "Action refusée : votre identité authentifiée ne correspond pas aux données envoyées.",
    UNAUTHORIZED:
      "Session expirée ou non authentifiée. Veuillez vous reconnecter.",
    INVALID_REQUEST:
      "Informations d'entreprise invalides ou incomplètes.",
    INVALID_BUSINESS_ID:
      "Identifiant d'entreprise invalide.",
    MISSING_FOUNDER_EMAIL:
      "Une adresse email valide est requise pour créer une entreprise.",
  };

  if (code && friendlyByCode[code]) {
    const err = new Error(code === "BUSINESS_ALREADY_EXISTS" ? code : `${code}: ${friendlyByCode[code]}`);
    (err as any).status = status;
    (err as any).code = code;
    return err;
  }

  const finalCode = code || `PROVISIONING_HTTP_${status}`;
  const finalMsg = message ? `${finalCode}: ${message}` : `${finalCode}: Échec de la création de l'entreprise.`;
  const err = new Error(finalMsg);
  (err as any).status = status;
  (err as any).code = finalCode;
  return err;
}
