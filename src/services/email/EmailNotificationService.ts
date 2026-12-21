/**
 * FINOPS ERP - Email Notification Service
 * Handles template rendering and email dispatching via Resend / SendGrid or SMTP webhook.
 */

export interface SendEmailOptions {
  to: string | string[];
  subject: string;
  title: string;
  message: string;
  notificationType?: string;
  severity?: string;
  actionUrl?: string;
  actionLabel?: string;
  businessId?: string;
}

export interface EmailSendResult {
  success: boolean;
  provider: "RESEND" | "SENDGRID" | "SIMULATED" | "CUSTOM";
  messageId?: string;
  error?: string;
}

function sanitizeProviderError(raw: unknown): string {
  const str = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : String(raw || "");
  return str
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [REDACTED]")
    .replace(/(?:re_|re\.|SG\.)[A-Za-z0-9._\-]{8,}/g, "[REDACTED]")
    .replace(/tok_[A-Za-z0-9]+/gi, "[TOKEN_REDACTED]")
    .trim()
    .slice(0, 240);
}

function sanitizeUrlForLog(rawUrl?: string): string {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[URL]";
  }
}

export function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getAllowedHttpOrigins(): Set<string> {
  const origins = new Set<string>([
    "https://finopsht.vercel.app",
    "http://localhost",
    "http://127.0.0.1"
  ]);
  for (const candidate of [
    process.env.APP_URL,
    process.env.PUBLIC_APP_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.replace(/^https?:\/\//i, "")}`
      : undefined
  ]) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        origins.add(parsed.origin);
      }
    } catch {
      continue;
    }
  }
  return origins;
}

/**
 * Validates action URLs embedded in HTML emails.
 * Allows only valid HTTPS URLs or explicitly authorized HTTP application origins.
 * Blocks javascript:, data:, vbscript:, credentialed URLs, and arbitrary HTTP origins.
 */
export function sanitizeEmailActionUrl(rawUrl?: string): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\t]/.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  if (parsed.protocol === "https:") {
    return parsed.toString();
  }

  if (parsed.protocol === "http:") {
    const allowedOrigins = getAllowedHttpOrigins();
    if (
      allowedOrigins.has(parsed.origin) ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1"
    ) {
      return parsed.toString();
    }
  }

  return null;
}

export class EmailNotificationService {
  private static getFromAddress(): string {
    return process.env.EMAIL_FROM || "notifications@finops.haiti";
  }

  /**
   * Builds clean, responsive HTML email markup for FINOPS ERP notifications
   */
  public static buildNotificationHtml(options: SendEmailOptions): string {
    const brandColor = options.severity === "CRITICAL" ? "#ef4444" : options.severity === "HIGH" ? "#f59e0b" : "#06b6d4";
    const safeTypeLabel = escapeHtml(options.notificationType || "INFO");
    const safeTitle = escapeHtml(options.title);
    const safeMessage = escapeHtml(options.message);
    const safeActionLabel = escapeHtml(options.actionLabel || "Voir l'événement dans FINOPS ERP");
    const validatedActionUrl = sanitizeEmailActionUrl(options.actionUrl);
    const actionButton = validatedActionUrl
      ? `<div style="margin-top: 24px; text-align: center;">
          <a href="${escapeHtml(validatedActionUrl)}" style="background-color: ${brandColor}; color: #090d16; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 14px; display: inline-block;">
            ${safeActionLabel}
          </a>
         </div>`
      : "";

    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${safeTitle}</title>
      </head>
      <body style="font-family: system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #090d16; color: #e2e8f0; margin: 0; padding: 24px;">
        <div style="max-w-600px; margin: 0 auto; background-color: #0f172a; border: 1px solid #1e293b; border-radius: 16px; overflow: hidden;">
          <div style="padding: 24px; border-bottom: 1px solid #1e293b; background: linear-gradient(to right, #0f172a, #161e31);">
            <div style="display: flex; align-items: center; justify-content: space-between;">
              <span style="font-size: 20px; font-weight: 900; color: #38bdf8; letter-spacing: -0.5px;">FINOPS ERP</span>
              <span style="background-color: rgba(6, 182, 212, 0.1); color: ${brandColor}; border: 1px solid ${brandColor}; padding: 4px 10px; border-radius: 12px; font-size: 11px; font-weight: bold; text-transform: uppercase;">
                ${safeTypeLabel}
              </span>
            </div>
          </div>
          <div style="padding: 32px 24px;">
            <h2 style="font-size: 18px; font-weight: bold; color: #f8fafc; margin-top: 0; margin-bottom: 12px;">
              ${safeTitle}
            </h2>
            <p style="font-size: 14px; line-height: 1.6; color: #cbd5e1; margin-bottom: 20px; white-space: pre-wrap;">
              ${safeMessage}
            </p>
            ${actionButton}
          </div>
          <div style="padding: 16px 24px; background-color: #0b0f19; border-top: 1px solid #1e293b; text-align: center; font-size: 12px; color: #64748b;">
            Ce message a été généré automatiquement par FINOPS ERP suite à un événement système.
            <br>Pour gérer vos préférences de notification par email, rendez-vous dans vos paramètres de profil.
          </div>
        </div>
      </body>
      </html>
    `;
  }

  /**
   * Dispatches email via Resend, SendGrid, or fallback simulation
   */
  public static async sendEmail(options: SendEmailOptions): Promise<EmailSendResult> {
    const recipients = Array.isArray(options.to) ? options.to : [options.to];
    const validRecipients = recipients.filter(e => e && e.includes("@"));

    if (validRecipients.length === 0) {
      return {
        success: false,
        provider: "SIMULATED",
        error: "Aucun destinataire email valide fourni."
      };
    }

    const htmlContent = this.buildNotificationHtml(options);
    const textContent = `${options.title}\n\n${options.message}\n\n${options.actionUrl ? "Lien: " + options.actionUrl : ""}`;
    const subjectLine = options.subject ? options.subject : `[FINOPS ERP] ${options.title}`;
    const resendApiKey = (process.env.RESEND_API_KEY || "").trim();
    const sendgridApiKey = (process.env.SENDGRID_API_KEY || "").trim();
    const explicitProvider = (process.env.EMAIL_SERVICE_PROVIDER || "").trim().toUpperCase();
    const fromAddress = this.getFromAddress();

    const tryResend = async (): Promise<EmailSendResult> => {
      if (!resendApiKey) {
        return {
          success: false,
          provider: "RESEND",
          error: "RESEND_API_KEY manquant."
        };
      }
      try {
        const response = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${resendApiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            from: fromAddress,
            to: validRecipients,
            subject: subjectLine,
            html: htmlContent,
            text: textContent
          })
        });

        const data: any = await response.json().catch(() => ({}));
        if (response.ok && data?.id) {
          console.log(`[EmailNotificationService] Sent email via Resend ID: ${data.id} to ${validRecipients.length} recipient(s)`);
          return { success: true, provider: "RESEND", messageId: String(data.id) };
        }
        const errMsg = sanitizeProviderError(
          data?.message || data?.error?.message || data?.error || `HTTP ${response.status}`
        );
        console.warn("[EmailNotificationService] Resend error:", errMsg);
        return { success: false, provider: "RESEND", error: errMsg || "Échec Resend." };
      } catch (err: any) {
        const errMsg = sanitizeProviderError(err);
        console.error("[EmailNotificationService] Failed to send via Resend:", errMsg);
        return { success: false, provider: "RESEND", error: errMsg || "Erreur réseau Resend." };
      }
    };

    const trySendGrid = async (): Promise<EmailSendResult> => {
      if (!sendgridApiKey) {
        return {
          success: false,
          provider: "SENDGRID",
          error: "SENDGRID_API_KEY manquant."
        };
      }
      try {
        const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${sendgridApiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            personalizations: [{ to: validRecipients.map(email => ({ email })) }],
            from: { email: fromAddress, name: "FINOPS ERP Notifications" },
            subject: subjectLine,
            content: [
              { type: "text/plain", value: textContent },
              { type: "text/html", value: htmlContent }
            ]
          })
        });

        if (response.ok || response.status === 202) {
          const messageId =
            response.headers?.get?.("x-message-id") || `sg_${Date.now()}`;
          console.log(`[EmailNotificationService] Sent email via SendGrid to ${validRecipients.length} recipient(s)`);
          return { success: true, provider: "SENDGRID", messageId };
        }
        const errText = sanitizeProviderError(await response.text().catch(() => `HTTP ${response.status}`));
        console.warn("[EmailNotificationService] SendGrid error:", errText);
        return { success: false, provider: "SENDGRID", error: errText || "Échec SendGrid." };
      } catch (err: any) {
        const errMsg = sanitizeProviderError(err);
        console.error("[EmailNotificationService] Failed to send via SendGrid:", errMsg);
        return { success: false, provider: "SENDGRID", error: errMsg || "Erreur réseau SendGrid." };
      }
    };

    // Respect explicit provider configuration first — NEVER fall through to SIMULATED on failure
    if (explicitProvider === "RESEND") {
      return tryResend();
    }
    if (explicitProvider === "SENDGRID") {
      return trySendGrid();
    }

    // Auto-select configured real providers — NEVER silently fall back to SIMULATED on failure
    if (explicitProvider !== "SIMULATED") {
      let lastFailure: EmailSendResult | null = null;

      if (resendApiKey) {
        const resendRes = await tryResend();
        if (resendRes.success) return resendRes;
        lastFailure = resendRes;
      }

      if (sendgridApiKey) {
        const sgRes = await trySendGrid();
        if (sgRes.success) return sgRes;
        lastFailure = sgRes;
      }

      if (lastFailure) {
        return lastFailure;
      }
    }

    // 3. FALLBACK SIMULATION (Only when no real provider API key is configured, or explicitly SIMULATED)
    console.log(
      `[EmailNotificationService] Simulated Email Dispatch: recipients=${validRecipients.length}, type=${options.notificationType || "INFO"}, url=${sanitizeUrlForLog(options.actionUrl)}`
    );

    return {
      success: true,
      provider: "SIMULATED",
      messageId: `sim_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`
    };
  }
}
