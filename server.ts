import express from "express";
import cors from "cors";
import path from "path";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import { z } from "zod";

import { AICFOPermissionEngine } from "./src/services/cfo/AICFOPermissionEngine";
import { AICFODataMasking } from "./src/services/cfo/AICFODataMasking";
import { AICFOSecureContextBuilder } from "./src/services/cfo/AICFOSecureContextBuilder";
import { AICFOResponseFilter } from "./src/services/cfo/AICFOResponseFilter";
import { AICFOServerAuditService as AICFOAuditService } from "./src/services/cfo/AICFOServerAuditService";
import { IdentityUserContext } from "./src/services/cfo/AICFOGovernanceTypes";
import { FinancialRatioEngine } from "./src/services/cfo/FinancialRatioEngine";
import {
  checkAdminStorageAvailability,
  getAdminApp,
  getAdminAuth,
  getAdminFirestore,
  getAdminStorageBucket,
  invalidateStorageAvailabilityCache,
} from "./src/lib/firebaseAdmin";
import {
  CSRF_COOKIE_NAME,
  CsrfConfigurationError,
  buildCsrfCookieHeader,
  evaluateCsrfRequest,
  generateSignedCsrfToken,
  isAllowedCorsOrigin,
  sanitizeClientSessionCookieValue,
  shouldReuseExistingCsrfCookie
} from "./src/domains/security/httpSecurityPolicy";
import { parseCookieHeader, shouldUseSecureCookie } from "./src/domains/security/UniqueSessionService";
import { runWithVercelOidcToken } from "./src/lib/vercelOidcContext";
export { runWithVercelOidcToken };
import { classifyFirebaseBackendError } from "./src/lib/firebaseErrorClassifier";
import { executeGovernanceExport, GovernanceExportError } from "./src/services/governance/GovernanceExportService";
import { AccountingPeriodService } from "./src/domains/accounting/services/AccountingPeriodService";
import { KycService } from "./src/services/kyc/KycService";
import { ServerProvisioningService } from "./src/services/business/ServerProvisioningService";
import {
  ServerTillProvisioningService,
  TILL_PROVISIONING_AUTHORIZED_ROLES
} from "./src/services/business/ServerTillProvisioningService";
import { TillSessionAdminService } from "./src/domains/cash/services/TillSessionAdminService";
import { CashContainerAdminService } from "./src/domains/cash/services/CashContainerAdminService";
import { BusinessActivationService } from "./src/services/business/BusinessActivationService";
import { InvitationService, ASSIGNABLE_INVITE_ROLES, INVITE_SENDER_ROLES } from "./src/services/business/InvitationService";
import { UserEmailSyncAdminService, UserEmailSyncError } from "./src/services/identity/UserEmailSyncAdminService";
import { validateInviteRoleAssignment } from "./src/domains/rbac/invitationRolePolicy";
import {
  RECEIVABLE_READ_ROLES as CANONICAL_RECEIVABLE_READ_ROLES,
  RECEIVABLE_APPROVE_ROLES as CANONICAL_RECEIVABLE_APPROVE_ROLES,
  RECEIVABLE_REPAYMENT_ROLES as CANONICAL_RECEIVABLE_REPAYMENT_ROLES,
  resolveReceivableTenantId
} from "./src/services/payroll/EmployeeReceivableService";
import { approvalRouter } from "./src/modules/workflow/approval/serverApprovalRoutes";
import { transferRouter } from "./src/routes/transferRoutes";
import { attendanceRouter } from "./src/routes/attendanceRoutes";
import { leavesRouter } from "./src/routes/leavesRoutes";
import { uniqueSessionRouter } from "./src/routes/uniqueSessionRoutes";
import { requireActiveUniqueSession } from "./src/domains/security/uniqueSessionMiddleware";
import { trustedDeviceRouter, kioskDeviceRouter } from "./src/routes/trustedDeviceRoutes";
import {
  requireKioskOrTrustedDevice,
  requireRecentReauth,
  requireTrustedOperationalDevice
} from "./src/domains/security/trustedDeviceMiddleware";
import { LedgerAdminService } from "./src/domains/accounting/services/LedgerAdminService";
import { BankReconciliationAdminService } from "./src/domains/accounting/services/BankReconciliationAdminService";
import { ExchangeRateAdminService } from "./src/domains/currency/services/ExchangeRateAdminService";
import { FinancialAlertAdminService } from "./src/domains/analytics/services/FinancialAlertAdminService";
import { BadgeAdminService } from "./src/domains/staff/services/BadgeAdminService";
import { PayrollReversalAdminService } from "./src/domains/payroll/services/PayrollReversalAdminService";
import { PayrollSealingAdminService } from "./src/domains/payroll/services/PayrollSealingAdminService";
import {
  WorkspaceOperationsAdminService,
  classifyWorkspaceContextServerError
} from "./src/domains/workspace/WorkspaceOperationsAdminService";
import {
  authenticateToken,
  authenticateIdentityOnly,
  requireSuperAdmin,
  AuthenticatedRequest,
  isInvalidTenantId
} from "./src/modules/workflow/approval/serverAuthMiddleware";

import crypto from "crypto";
import { LogSanitizer } from "./src/services/security/LogSanitizer";
import { ServerProfileVerificationError } from "./src/domains/rbac/serverEmployeeProfileVerifier";
import {
  extractRawOperationalProfileFromRecord,
  validateRoleOperationalProfileCompatibility
} from "./src/domains/rbac/operationalProfilePolicy";
import { SaasModuleId, normalizeSaasModuleList } from "./src/constants/saasModules";
import {
  resolveTenantEntitlementsServer,
  enforceServerModuleEntitlement,
  enforceServerQuotaAllowance,
  savePlanCommercialServer,
  archivePlanCommercialServer,
  updateTenantOverridesServer,
} from "./src/services/billing/ServerEntitlementGuard";

const PROFILE_SECURITY_ERROR_CODES = new Set<string>([
  "FORBIDDEN_OPERATIONAL_PROFILE",
  "MISSING_OPERATIONAL_PROFILE",
  "INVALID_OPERATIONAL_PROFILE",
  "RETIRED_OPERATIONAL_PROFILE",
  "FORBIDDEN_BARBER_ALIAS",
  "FORBIDDEN_ROLE_PROFILE_COMBINATION",
  "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
  "INACTIVE_ACTOR",
  "ROLE_SPOOFING_DETECTED",
  "OPERATIONAL_PROFILE_SPOOFING_DETECTED",
  "INVALID_OR_MISSING_ROLE",
  "BRANCH_ISOLATION_VIOLATION",
  "MISSING_BRANCH_SCOPE",
  "BRANCH_MISMATCH"
]);

dotenv.config();

// Server-side Log Level Configuration
const LOG_LEVEL = (process.env.LOG_LEVEL || (process.env.NODE_ENV === "production" ? "warn" : "info")).toLowerCase();
const isDebugEnabled = LOG_LEVEL === "debug";
const isInfoEnabled = LOG_LEVEL === "debug" || LOG_LEVEL === "info";

function serverLog(message: string, ...args: any[]) {
  if (isInfoEnabled) {
    const sanitized = LogSanitizer.sanitizeArgs([message, ...args]);
    console.log(...sanitized);
  }
}

function serverWarn(message: string, ...args: any[]) {
  if (LOG_LEVEL !== "silent") {
    const sanitized = LogSanitizer.sanitizeArgs([message, ...args]);
    console.warn(...sanitized);
  }
}

function serverError(message: string, ...args: any[]) {
  if (LOG_LEVEL !== "silent") {
    const sanitized = LogSanitizer.sanitizeArgs([message, ...args]);
    console.error(...sanitized);
  }
}

// In-Memory API Rate Limiter
const apiRateLimitMap = new Map<string, number[]>();
function checkRateLimit(ip: string, maxRequests = 120, windowMs = 60000): boolean {
  const now = Date.now();
  const cutoff = now - windowMs;
  const timestamps = (apiRateLimitMap.get(ip) || []).filter(t => t > cutoff);
  if (timestamps.length >= maxRequests) {
    return false;
  }
  timestamps.push(now);
  apiRateLimitMap.set(ip, timestamps);
  return true;
}

// Initialize Firebase Admin SDK with robust project discovery & service account binding
try {
  getAdminApp();
} catch (e: any) {
  console.error("❌ Firebase Admin initialization failed:", e);
}

// Extract clean, human-readable helper from Gemini API wrapped JSON string
function getCleanErrorMessage(error: any): string {
  if (!error) return "Unknown API Error";
  if (error?.error?.message) return error.error.message;
  const msg = error.message || "";
  if (typeof msg === "string" && msg.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(msg);
      if (parsed?.error?.message) {
        return parsed.error.message;
      }
    } catch (e) {
      // Ignore parsing error
    }
  }
  return typeof error === "string" ? error : (error.message || error.toString());
}

export const CFO_GEMINI_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.1-flash-lite",
  "gemini-flash-latest",
] as const;
export const CFO_ANALYZE_TIME_BUDGET_MS = 7500;
export const CFO_NARRATIVE_TIME_BUDGET_MS = 7500;

function createAbortError(reason: string): Error {
  try {
    return new DOMException(reason, "AbortError");
  } catch {
    const err = new Error(reason);
    err.name = "AbortError";
    return err;
  }
}

async function runWithAbortDeadline<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  remainingMs: number,
  reason = "CFO_TIME_BUDGET_EXCEEDED"
): Promise<T> {
  if (remainingMs <= 0) {
    throw createAbortError(reason);
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const abortErr = createAbortError(reason);
      controller.abort(abortErr);
      reject(abortErr);
    }, remainingMs);
  });
  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Exponential backoff retry helper specifically designed to handle rate-limiting (429 / Quota Exhaustion) & 503 Service Unavailable / High Demand
export async function executeWithBackoff<T>(
  fn: (modelName?: string, abortSignal?: AbortSignal) => Promise<T>,
  retries = 2,
  delay = 800,
  fallbackModels: readonly string[] = [],
  deadlineMs?: number
): Promise<T> {
  const currentModel = fallbackModels[0];
  const remainingBeforeAttempt = deadlineMs !== undefined ? deadlineMs - Date.now() : undefined;
  if (remainingBeforeAttempt !== undefined && remainingBeforeAttempt <= 0) {
    throw createAbortError("CFO_TIME_BUDGET_EXCEEDED");
  }
  try {
    if (remainingBeforeAttempt !== undefined) {
      return await runWithAbortDeadline(
        (signal) => fn(currentModel, signal),
        remainingBeforeAttempt
      );
    }
    return await fn(currentModel);
  } catch (error: any) {
    const errorMsg = String(error?.message || error).toLowerCase();
    if (
      errorMsg.includes("cfo_time_budget_exceeded") ||
      (deadlineMs !== undefined && Date.now() >= deadlineMs)
    ) {
      throw error;
    }

    const isTransientError =
      error?.status === 429 ||
      error?.statusCode === 429 ||
      error?.status === 503 ||
      error?.statusCode === 503 ||
      error?.status === 404 ||
      error?.statusCode === 404 ||
      error?.status === 500 ||
      error?.statusCode === 500 ||
      error?.status === 502 ||
      error?.statusCode === 502 ||
      error?.status === 504 ||
      error?.statusCode === 504 ||
      errorMsg.includes("429") ||
      errorMsg.includes("503") ||
      errorMsg.includes("no longer available") ||
      errorMsg.includes("unavailable") ||
      errorMsg.includes("high demand") ||
      errorMsg.includes("temporary") ||
      errorMsg.includes("overloaded") ||
      errorMsg.includes("quota") ||
      errorMsg.includes("exhausted") ||
      errorMsg.includes("rate limit") ||
      errorMsg.includes("too many requests") ||
      errorMsg.includes("try again later");

    const isSpendCap =
      errorMsg.includes("spending cap") ||
      errorMsg.includes("spend cap") ||
      errorMsg.includes("billing");

    if (isTransientError && !isSpendCap && retries > 0) {
      const nextFallbackModels = fallbackModels.length > 1 ? fallbackModels.slice(1) : fallbackModels;
      if (deadlineMs !== undefined) {
        const remainingForBackoff = deadlineMs - Date.now();
        if (remainingForBackoff <= 250) {
          throw createAbortError("CFO_TIME_BUDGET_EXCEEDED");
        }
        const boundedDelay = Math.min(delay, remainingForBackoff - 200);
        console.info(`[Gemini API] Retrying request with model '${nextFallbackModels[0] || CFO_GEMINI_MODELS[0]}'... (${retries} retries left, ${Math.round(remainingForBackoff)}ms budget left)`);
        if (boundedDelay > 0) {
          await new Promise((resolve) => setTimeout(resolve, boundedDelay));
        }
      } else {
        console.info(`[Gemini API] Retrying request with model '${nextFallbackModels[0] || CFO_GEMINI_MODELS[0]}'... (${retries} retries left)`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      return executeWithBackoff(fn, retries - 1, Math.round(delay * 1.5), nextFallbackModels, deadlineMs);
    }
    throw error;
  }
}

// Initialize server-side Gemini client
let ai: GoogleGenAI | null = null;
if (process.env.GEMINI_API_KEY) {
  ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
} else {
  console.warn("⚠️ Warning: GEMINI_API_KEY environment variable is not set. AI CFO will fall back to rule-based mock insights.");
}

// Zod Schema to validate Gemini AI CFO Response
const cfoResponseSchema = z.object({
  summary: z.string(),
  metrics: z.object({
    cash_flow: z.string(),
    fraud_risk: z.string(),
    profit_ratio: z.string(),
    financial_health_score: z.number().min(0).max(100)
  }),
  alerts: z.array(z.object({
    type: z.enum(["info", "warning", "success"]),
    text: z.string()
  })),
  recommendations: z.array(z.string())
});

const cfoGeminiSchema = {
  type: Type.OBJECT,
  properties: {
    summary: { type: Type.STRING },
    metrics: {
      type: Type.OBJECT,
      properties: {
        cash_flow: { type: Type.STRING },
        fraud_risk: { type: Type.STRING },
        profit_ratio: { type: Type.STRING },
        financial_health_score: { type: Type.NUMBER }
      },
      required: ["cash_flow", "fraud_risk", "profit_ratio", "financial_health_score"]
    },
    alerts: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          type: { type: Type.STRING, enum: ["info", "warning", "success"] },
          text: { type: Type.STRING }
        },
        required: ["type", "text"]
      }
    },
    recommendations: {
      type: Type.ARRAY,
      items: { type: Type.STRING }
    }
  },
  required: [
    "summary",
    "metrics",
    "alerts",
    "recommendations"
  ]
};

// Robust defensive JSON repair helper
function repairJsonString(jsonStr: string): string {
  let cleaned = jsonStr.trim();
  
  // Remove markdown block wraps if any
  if (cleaned.startsWith("```json")) {
    cleaned = cleaned.substring(7);
  } else if (cleaned.startsWith("```")) {
    cleaned = cleaned.substring(3);
  }
  if (cleaned.endsWith("```")) {
    cleaned = cleaned.substring(0, cleaned.length - 3);
  }
  cleaned = cleaned.trim();

  // 1. Remove trailing commas in objects and arrays
  cleaned = cleaned.replace(/,\s*([\]}])/g, '$1');

  // 2. Fix missing double-quotes around keys if generated loosely
  cleaned = cleaned.replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":');

  // 3. Add missing commas between properties
  cleaned = cleaned.replace(/"\s+(?="[a-zA-Z0-9_]+":)/g, '", ');

  return cleaned;
}

export function buildContentSecurityPolicy(env: NodeJS.ProcessEnv = process.env): string {
  const isEmulatorOnly = env.FINOPS_EMULATOR_ONLY?.trim().toLowerCase() === "true";
  const isLocalDev =
    env.NODE_ENV !== "production" &&
    env.VERCEL !== "1" &&
    !env.VERCEL_ENV &&
    !env.K_SERVICE;

  const connectSrc =
    isLocalDev && isEmulatorOnly
      ? "connect-src 'self' https: wss: http://127.0.0.1:9099 http://localhost:9099 http://127.0.0.1:8088 http://localhost:8088 ws://localhost:24678 ws://127.0.0.1:24678;"
      : "connect-src 'self' https: wss:;";

  return `default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval'; ${connectSrc} frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com https://ai.studio https://*.run.app https://*.web.app https://*.cloud.google.com; object-src 'none'; base-uri 'self';`;
}

export async function createApp() {
  const app = express();

  // Propagate Vercel OIDC header into AsyncLocalStorage across all async middlewares and routes
  app.use((req, _res, next) => {
    if (typeof runWithVercelOidcToken === "function") {
      return runWithVercelOidcToken(req, () => next());
    }
    return next();
  });

  // F1: Strict anchored CORS configuration (rejects unauthorized origins and substring spoofs)
  const corsOptions: cors.CorsOptions = {
    origin: (origin, callback) => {
      if (isAllowedCorsOrigin(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Idempotency-Key",
      "X-Requested-With",
      "X-CSRF-Token",
      "X-Client-Session-Id",
      "x-business-id",
      "x-correlation-id",
      "x-client-version"
    ]
  };
  app.use(cors(corsOptions));

  // Handle explicit preflight requests with the exact same strict policy
  app.options("*", cors(corsOptions));

  // Security HTTP Headers Middleware (Enterprise Grade)
  app.use((req, res, next) => {
    // 1. Content Security Policy (permitting AI Studio & Cloud Run iframe embedding and direct preview)
    res.setHeader("Content-Security-Policy", buildContentSecurityPolicy());
    // 2. MIME Sniffing Protection
    res.setHeader("X-Content-Type-Options", "nosniff");
    // 3. XSS Protection
    res.setHeader("X-XSS-Protection", "1; mode=block");
    // 4. Referrer Policy
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    // 5. Device Permissions Policy
    res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");

    // 6. PWA static headers & session cookie isolation (never attach session cookies to public PWA static assets)
    const reqPath = (req.path || "").toLowerCase();
    const isPublicPwaAsset =
      reqPath === "/sw.js" ||
      reqPath === "/manifest.webmanifest" ||
      reqPath === "/offline.html" ||
      reqPath.startsWith("/icons/") ||
      reqPath.startsWith("/assets/");

    if (reqPath === "/sw.js") {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Service-Worker-Allowed", "/");
    } else if (reqPath === "/manifest.webmanifest") {
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
    } else if (reqPath === "/offline.html") {
      res.setHeader("Cache-Control", "no-cache");
    }

    if (!isPublicPwaAsset) {
      // F6: Strictly sanitize x-client-session-id to block cookie-parameter or CRLF injection
      const sessionId = sanitizeClientSessionCookieValue(req.headers["x-client-session-id"]);
      res.setHeader("Set-Cookie", `finops_sess=${sessionId}; Path=/; HttpOnly; SameSite=None; Secure; Partitioned`);
    }

    next();
  });

  // Server-Side Request Sanitization & Rate Limiting Middleware
  app.use("/api", (req, res, next) => {
    const clientIp = req.ip || req.socket.remoteAddress || "unknown_ip";
    
    // Check rate limit (120 reqs/min)
    if (!checkRateLimit(clientIp, 120, 60000)) {
      serverWarn(`[RateLimiter] IP ${clientIp} exceeded rate limit on ${req.originalUrl}`);
      return res.status(429).json({ error: "Too many requests. Please try again in a moment." });
    }

    if (isDebugEnabled) {
      serverLog(`[API Request] ${req.method} ${req.originalUrl} from IP: ${clientIp}`);
    }

    next();
  });

  // Parse JSON payloads with generous limit to avoid PayloadTooLargeError for large ERP database datasets
  app.use(express.json({ limit: "100mb" }));
  app.use(express.urlencoded({ limit: "100mb", extended: true }));

  // Re-bind Vercel OIDC AsyncLocalStorage after body stream parsing callbacks
  app.use((req, _res, next) => {
    if (typeof runWithVercelOidcToken === "function") {
      return runWithVercelOidcToken(req, () => next());
    }
    return next();
  });

  // F3: Anti-CSRF Signed Double-Submit Token Handshake Endpoint (stable reuse, no multi-tab thrashing)
  app.get("/api/auth/csrf-token", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const cookies = parseCookieHeader(req.headers.cookie);
      const existingToken = cookies[CSRF_COOKIE_NAME];
      const force = req.query?.force === "1" || req.query?.force === "true";
      const nowMs = Date.now();
      const reuseCheck = !force ? shouldReuseExistingCsrfCookie(existingToken, process.env, nowMs) : { reuse: false };

      let csrfToken: string;
      let expiresAtSec: number;
      let reused = false;

      if (reuseCheck.reuse && existingToken && reuseCheck.expiresAtSec) {
        csrfToken = existingToken;
        expiresAtSec = reuseCheck.expiresAtSec;
        reused = true;
      } else {
        csrfToken = generateSignedCsrfToken(process.env, { nowMs });
        const parts = csrfToken.split(".");
        expiresAtSec = Number(parts[2]);
        res.append(
          "Set-Cookie",
          buildCsrfCookieHeader(csrfToken, { secure: shouldUseSecureCookie(req) })
        );
      }

      res.setHeader("X-CSRF-Token", csrfToken);
      return res.json({
        csrfToken,
        expiresAt: new Date(expiresAtSec * 1000).toISOString(),
        reused,
        timestamp: new Date(nowMs).toISOString()
      });
    } catch (err: any) {
      if (err instanceof CsrfConfigurationError) {
        serverWarn("[CSRF Security] Handshake rejected: CSRF_HMAC_SECRET is missing in this environment.");
        return res.status(503).json({
          error: "CSRF_CONFIG_ERROR",
          code: "CSRF_CONFIG_ERROR",
          message: "Configuration de sécurité CSRF indisponible sur cet environnement."
        });
      }
      serverWarn("[CSRF Security] Handshake failed unexpectedly:", err?.message || "unknown");
      return res.status(500).json({
        error: "CSRF_HANDSHAKE_ERROR",
        code: "CSRF_HANDSHAKE_ERROR",
        message: "Impossible d'émettre un jeton anti-CSRF."
      });
    }
  });

  // F3: Anti-CSRF Protection Middleware (Origin + Sec-Fetch-Site + HMAC v2 double-submit, no per-mutation rotation)
  app.use("/api", (req, res, next) => {
    const method = req.method.toUpperCase();
    const isStateChanging = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";

    if (isStateChanging) {
      const verdict = evaluateCsrfRequest(req.headers as Record<string, any>);
      if (!verdict.allowed) {
        const status = verdict.httpStatus || 403;
        serverWarn(
          `[CSRF Protection] State-changing ${method} request to ${req.originalUrl} rejected (${status}): ${verdict.code}`
        );
        return res.status(status).json({
          error: verdict.code || "CSRF_TOKEN_INVALID",
          code: verdict.code || "CSRF_TOKEN_INVALID",
          message: verdict.message || "Invalid or missing anti-CSRF security token."
        });
      }
    }

    next();
  });

  // API endpoint: Event Orchestrator Handler
  app.post("/api/orchestrator", async (req, res) => {
    try {
      const { event } = req.body || {};
      console.log(`[Server Orchestrator API] Received event: ${event || "PING"}`);
      res.json({
        success: true,
        received: true,
        event: event || "PING",
        timestamp: new Date().toISOString()
      });
    } catch (err: any) {
      console.error("[Server Orchestrator API] Error:", err);
      res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Failed to process orchestrator event."
      });
    }
  });

  // API endpoint: Telemetry Ingestor Handler
  app.post("/api/telemetry", async (req, res) => {
    try {
      const telemetryData = req.body || {};
      res.json({
        success: true,
        received: true,
        count: Array.isArray(telemetryData) ? telemetryData.length : 1,
        timestamp: new Date().toISOString()
      });
    } catch (err: any) {
      console.error("[Server Telemetry API] Error:", err);
      res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Failed to process telemetry."
      });
    }
  });

  // API endpoint: Status checks
  app.get("/api/health", (req, res) => {
    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
      offlineReady: true,
      service: "FinOps Enterprise ERP Engine",
    });
  });

  function resolveServerRouteTenant(
    req: AuthenticatedRequest,
    res: express.Response,
    explicitBizId?: string
  ): string | null {
    const user = req.user;
    if (!user) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      return null;
    }

    const explicitStr = typeof explicitBizId === "string" ? explicitBizId.trim() : "";
    const bodyBizCamel = typeof req.body?.businessId === "string" ? req.body.businessId.trim() : "";
    const bodyBizSnake = typeof req.body?.business_id === "string" ? req.body.business_id.trim() : "";
    const queryBizCamel = typeof req.query?.businessId === "string" ? req.query.businessId.trim() : "";
    const queryBizSnake = typeof req.query?.business_id === "string" ? req.query.business_id.trim() : "";
    const headerBizRaw = req.headers["x-business-id"];
    const headerBiz = typeof headerBizRaw === "string" ? headerBizRaw.trim() : "";

    const providedTenants = [
      explicitStr,
      bodyBizCamel,
      bodyBizSnake,
      queryBizCamel,
      queryBizSnake,
      headerBiz
    ].filter(Boolean);

    if (providedTenants.length > 1) {
      const uniqueTenants = new Set(providedTenants);
      if (uniqueTenants.size > 1) {
        res.status(403).json({
          error: "FORBIDDEN_TENANT_ACCESS",
          message: "Contradictory tenant identifiers (businessId vs business_id or header) in request."
        });
        return null;
      }
    }

    const requestedBizId = providedTenants[0] || "";

    if (user.isSuperAdmin) {
      const targetBiz = requestedBizId || user.business_id || "";
      if (!targetBiz || isInvalidTenantId(targetBiz)) {
        res.status(400).json({
          error: "MISSING_TENANT_CONTEXT",
          message: "SuperAdmin must specify a valid target businessId."
        });
        return null;
      }
      return targetBiz;
    }

    if (requestedBizId && requestedBizId !== user.business_id) {
      res.status(403).json({
        error: "FORBIDDEN_TENANT_ACCESS",
        message: "Client is not authorized to operate on another tenant."
      });
      return null;
    }

    if (!user.business_id || isInvalidTenantId(user.business_id)) {
      res.status(403).json({
        error: "TENANT_BINDING_REQUIRED",
        message: "No verified business/tenant association found for this user."
      });
      return null;
    }

    return user.business_id;
  }

  // Gate 22: Server-authoritative SaaS Module Entitlement Middleware (Fail-Closed)
  const requireModuleEntitlement = (moduleId: SaasModuleId) => {
    return async (
      req: AuthenticatedRequest,
      res: express.Response,
      next: express.NextFunction
    ) => {
      try {
        if (!req.user) {
          return res.status(401).json({
            success: false,
            error: "UNAUTHORIZED",
            message: "Authentication required."
          });
        }
        const role = String(req.user.role || "").trim().toUpperCase();
        if (req.user.isSuperAdmin || role === "SUPER_ADMIN") {
          return next();
        }
        const businessId =
          req.user.business_id ||
          (req.user as any).businessId ||
          (typeof req.body?.businessId === "string" ? req.body.businessId.trim() : "") ||
          (typeof req.body?.business_id === "string" ? req.body.business_id.trim() : "") ||
          (typeof req.query?.businessId === "string" ? req.query.businessId.trim() : "");
        if (!businessId || isInvalidTenantId(businessId)) {
          return res.status(403).json({
            success: false,
            error: "MISSING_TENANT_CONTEXT",
            code: "MISSING_TENANT_CONTEXT",
            message: "Contexte d'entreprise (business_id) requis pour vérifier l'abonnement du tenant."
          });
        }
        const check = await enforceServerModuleEntitlement(
          getAdminFirestore(),
          {
            uid: req.user.uid,
            email: req.user.email || "",
            role,
            businessId,
            isSuperAdmin: req.user.isSuperAdmin
          },
          businessId,
          moduleId
        );
        if (!check.allowed) {
          return res.status(check.httpStatus).json({
            success: false,
            error: check.error || "MODULE_NOT_ENTITLED",
            code: check.error || "MODULE_NOT_ENTITLED",
            moduleId: check.moduleId,
            planId: check.entitlements?.planId || null,
            subscriptionStatus: check.entitlements?.status || null,
            message: check.message
          });
        }
        return next();
      } catch (err: any) {
        console.error(`[EntitlementGuard:${moduleId}] Verification failed:`, err);
        return res.status(403).json({
          success: false,
          error: "ENTITLEMENT_CHECK_FAILED",
          code: "ENTITLEMENT_CHECK_FAILED",
          message: "Impossible de vérifier les droits d'abonnement pour ce module."
        });
      }
    };
  };

  const MAINTENANCE_ADMIN_ROLES = new Set(["OWNER", "ADMIN", "SUPER_ADMIN"]);
  const INTEGRITY_VALIDATION_ROLES = new Set([
    "OWNER",
    "ADMIN",
    "MANAGER",
    "ACCOUNTANT",
    "FINANCE",
    "HEAD_TELLER",
    "AUDITOR",
    "SUPER_ADMIN"
  ]);
  const RECEIVABLE_READ_ROLES = new Set<string>(CANONICAL_RECEIVABLE_READ_ROLES);
  const RECEIVABLE_APPROVE_ROLES = new Set<string>(CANONICAL_RECEIVABLE_APPROVE_ROLES);
  const RECEIVABLE_REPAYMENT_ROLES = new Set<string>(CANONICAL_RECEIVABLE_REPAYMENT_ROLES);

  // API endpoint: Snapshot Retention Pruning (Scheduled Cron / Cloud Function endpoint)
  // Prunes snapshots older than 30 days across metric_snapshots and performance collections
  app.post("/api/maintenance/prune-snapshots", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.body?.businessId);
      if (!businessId) return;

      const userRole = (req.user!.role || "").toUpperCase();
      if (!req.user!.isSuperAdmin && !MAINTENANCE_ADMIN_ROLES.has(userRole)) {
        return res.status(403).json({
          error: "FORBIDDEN_ROLE",
          message: "Only tenant Owners/Admins or SuperAdmins can prune snapshots."
        });
      }

      const rawRetention = req.body?.retentionDays;
      const retentionDays =
        rawRetention !== undefined ? Number(rawRetention) : 30;
      if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
        return res.status(400).json({
          error: "INVALID_RETENTION_DAYS",
          message: "retentionDays must be a valid integer between 1 and 3650."
        });
      }

      const { purgeExpiredSnapshotsWithAdmin } = await import(
        "./src/services/business/snapshot/SnapshotRetentionAdminService"
      );
      const adminFirestore = getAdminFirestore();
      const result = await purgeExpiredSnapshotsWithAdmin(
        businessId,
        {
          retentionDays,
          dailyRetentionDays: retentionDays,
          weeklyRetentionDays: 90
        },
        adminFirestore
      );

      console.log(`[Maintenance API] Snapshot purge completed for ${businessId}:`, result);
      res.json({
        success: true,
        businessId,
        message: `Purged snapshots older than ${retentionDays} days`,
        ...result,
        timestamp: new Date().toISOString()
      });
    } catch (err: any) {
      console.error("[Maintenance API] Snapshot prune error:", err);
      const code = err?.code || err?.message || "";
      if (code === "TENANT_ISOLATION_VIOLATION") {
        return res.status(403).json({
          error: "TENANT_ISOLATION_VIOLATION",
          message: "Tenant isolation violation detected during snapshot purge."
        });
      }
      if (code === "MISSING_TENANT_CONTEXT") {
        return res.status(400).json({
          error: "MISSING_TENANT_CONTEXT",
          message: "Valid businessId is required."
        });
      }
      res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Failed to prune snapshots."
      });
    }
  });

  // API endpoint: SSOT Data Redundancy Cleanup Migration (Phase 1.2)
  app.post("/api/maintenance/ssot-cleanup", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.body?.businessId);
      if (!businessId) return;

      const userRole = (req.user!.role || "").toUpperCase();
      if (!req.user!.isSuperAdmin && !MAINTENANCE_ADMIN_ROLES.has(userRole)) {
        return res.status(403).json({
          error: "FORBIDDEN_ROLE",
          message: "Only tenant Owners/Admins or SuperAdmins can run SSOT cleanup."
        });
      }

      const { runSSOTCleanupMigrationWithAdmin } = await import(
        "./src/services/business/SSOTCleanupAdminService"
      );
      const adminFirestore = getAdminFirestore();
      const summary = await runSSOTCleanupMigrationWithAdmin(
        businessId,
        adminFirestore
      );

      console.log(`[Maintenance API] SSOT cleanup completed for ${businessId}:`, summary);
      res.json({
        success: true,
        summary
      });
    } catch (err: any) {
      console.error("[Maintenance API] SSOT cleanup error:", err);
      const code = err?.code || err?.message || "";
      if (code === "TENANT_ISOLATION_VIOLATION") {
        return res.status(403).json({
          error: "TENANT_ISOLATION_VIOLATION",
          message: "Tenant isolation violation detected during SSOT cleanup."
        });
      }
      if (code === "MISSING_TENANT_CONTEXT") {
        return res.status(400).json({
          error: "MISSING_TENANT_CONTEXT",
          message: "Valid businessId is required."
        });
      }
      res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Failed to execute SSOT cleanup."
      });
    }
  });

  // API endpoint: Referential & Foreign Key Integrity Validator (Phase 2.2 Trigger & Scan)
  app.post("/api/integrity/validate-foreign-keys", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.body?.businessId);
      if (!businessId) return;

      const userRole = (req.user!.role || "").toUpperCase();
      if (!req.user!.isSuperAdmin && !INTEGRITY_VALIDATION_ROLES.has(userRole)) {
        return res.status(403).json({
          valid: false,
          error: "FORBIDDEN_ROLE",
          message: "Your role is not authorized to run referential integrity checks."
        });
      }

      const { entityType, entityData } = req.body || {};
      if (!entityType || typeof entityType !== "string" || !entityData || typeof entityData !== "object") {
        return res.status(400).json({
          valid: false,
          error: "INVALID_INTEGRITY_PAYLOAD",
          message: "Both entityType (string) and entityData (object) are required when validating an entity."
        });
      }

      const entityBiz1 = typeof entityData.businessId === "string" ? entityData.businessId.trim() : "";
      const entityBiz2 = typeof entityData.business_id === "string" ? entityData.business_id.trim() : "";
      if (entityBiz1 && entityBiz2 && entityBiz1 !== entityBiz2) {
        return res.status(403).json({
          valid: false,
          error: "FORBIDDEN_TENANT_ACCESS",
          message: "Contradictory businessId and business_id on entityData."
        });
      }

      const entityBiz = entityBiz1 || entityBiz2;
      if (entityBiz && entityBiz !== businessId) {
        return res.status(403).json({
          valid: false,
          error: "FORBIDDEN_TENANT_ACCESS",
          message: "Entity businessId does not match authorized tenant."
        });
      }

      const { validateEntityForeignKeysWithAdmin } = await import(
        "./src/services/integrity/ForeignKeyIntegrityAdminValidator"
      );
      const adminFirestore = getAdminFirestore();
      await validateEntityForeignKeysWithAdmin(businessId, entityData, entityType, adminFirestore);

      return res.json({
        valid: true,
        businessId,
        entityType,
        message: "Foreign key referential constraints satisfied."
      });
    } catch (err: any) {
      console.error("[Integrity API] Foreign key integrity violation:", err);
      if (err?.code === "FORBIDDEN_TENANT_ACCESS") {
        return res.status(403).json({
          valid: false,
          error: "FORBIDDEN_TENANT_ACCESS",
          code: "FORBIDDEN_TENANT_ACCESS",
          message: "Cross-tenant foreign key reference is forbidden.",
          fieldName: err.fieldName,
          missingId: err.missingId,
          referencedCollection: err.referencedCollection
        });
      }
      if (
        err?.name === "ForeignKeyIntegrityViolationError" ||
        err?.code === "FOREIGN_KEY_INTEGRITY_VIOLATION"
      ) {
        return res.status(400).json({
          valid: false,
          error: "FOREIGN_KEY_VIOLATION",
          code: err.code || "FOREIGN_KEY_VIOLATION",
          message: "Referential integrity constraint failed.",
          fieldName: err.fieldName,
          missingId: err.missingId,
          referencedCollection: err.referencedCollection
        });
      }
      res.status(500).json({
        valid: false,
        error: "INTERNAL_SERVER_ERROR",
        message: "Failed to validate referential integrity."
      });
    }
  });

  // API endpoint: Phase 6A Approval Gateway
  app.use("/api/approvals", approvalRouter);

  // API endpoints: Phase 3 Transfer Intake & Payout Gateway & Forensic Verification
  // FTDS Gate 25B-2: enforce active unique session on all transfer/cash routes; leave /api/audit open for forensic denials.
  app.use("/api/cash/transfers", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), transferRouter);
  app.use("/api/transfers", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), transferRouter);
  // Gate 25E: Restrict /api/audit strictly to audit endpoints so transfer mutations cannot bypass FTDS/entitlement via shadow alias.
  app.use(
    "/api/audit",
    (req, res, next) => {
      if (req.path === "/verify-log" || req.path === "/forensic-logs") {
        return next();
      }
      return res.status(404).json({
        success: false,
        error: "AUDIT_ROUTE_NOT_FOUND",
        code: "AUDIT_ROUTE_NOT_FOUND",
        message: "Route d'audit introuvable."
      });
    },
    transferRouter
  );
  app.use("/api/attendance", attendanceRouter);
  app.use("/api/leaves", leavesRouter);
  // FTDS Gate 25B-1: Single active session per UID (never mounted on /api/audit/forensic-logs)
  app.use("/api/security/session", uniqueSessionRouter);
  // FTDS Gate 25C-1: Trusted Devices & Kiosk Devices core API (not yet enforced on business routes)
  app.use("/api/security/devices", trustedDeviceRouter);
  app.use("/api/security/kiosks", kioskDeviceRouter);

  // API endpoint: Phase D2 — Controlled Server-Side Auto-Provisioning of Tills & Safes (Firebase Admin SDK)
  app.post("/api/cash/tills/auto-provision", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const body = req.body || {};
      if (
        (body.businessId !== undefined && typeof body.businessId !== "string") ||
        (body.business_id !== undefined && typeof body.business_id !== "string")
      ) {
        return res.status(400).json({
          success: false,
          error: "INVALID_PROVISIONING_PARAMS",
          message: "businessId and business_id must be valid strings when provided."
        });
      }

      if (
        (body.actorUid && body.actorUid !== req.user.uid) ||
        (body.userId && body.userId !== req.user.uid) ||
        (body.actor?.uid && body.actor.uid !== req.user.uid)
      ) {
        return res.status(403).json({
          success: false,
          error: "IDENTITY_SPOOFING_DETECTED",
          message: "Actor UID must match the authenticated user."
        });
      }

      const businessId = resolveServerRouteTenant(req, res, body.businessId);
      if (!businessId) return;

      const userRole = (req.user.role || "").trim().toUpperCase();
      if (!req.user.isSuperAdmin && !TILL_PROVISIONING_AUTHORIZED_ROLES.has(userRole)) {
        return res.status(403).json({
          success: false,
          error: "FORBIDDEN_ROLE",
          message: "Your role is not authorized to auto-provision tills."
        });
      }

      const bodyProfileInfo = extractRawOperationalProfileFromRecord(body);
      if (bodyProfileInfo.conflict) {
        return res.status(403).json({
          success: false,
          error: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          code: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          message: "Conflicting operational_profile and operationalProfile fields."
        });
      }

      const actor = {
        uid: req.user.uid,
        email: req.user.email || "",
        name: req.user.email || req.user.uid,
        role: req.user.isSuperAdmin ? "SUPER_ADMIN" : userRole,
        business_id: businessId,
        branch_id: req.user.branch_id,
        isSuperAdmin: Boolean(req.user.isSuperAdmin)
      };

      const result = await ServerTillProvisioningService.autoProvisionTillsForBusiness(
        businessId,
        actor,
        {
          branchId: body.branchId,
          initialEmployees: body.initialEmployees,
          requestedTillIds: body.requestedTillIds,
          requestedSafeIds: body.requestedSafeIds,
          claimedRole: body.actorRole ?? body.claimedRole ?? body.actor?.role,
          claimedProfile:
            body.claimedProfile ??
            body.actor?.operational_profile ??
            body.actor?.operationalProfile ??
            bodyProfileInfo.rawValue
        }
      );

      serverLog(
        `[Cash Provisioning API] Auto-provisioned tills for ${businessId}: created=${result.tillsCreated}, existing=${result.existingTillsCount}`
      );

      return res.json({
        success: true,
        businessId,
        ...result
      });
    } catch (error: any) {
      serverError("[Cash Provisioning API] Error:", error);
      const code = error?.code || error?.message || "";
      if (code === "UNAUTHORIZED") {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }
      if (error instanceof ServerProfileVerificationError && error.statusCode === 503) {
        return res.status(503).json({
          success: false,
          error: error.code,
          code: error.code,
          message: error.message
        });
      }
      if (
        error instanceof ServerProfileVerificationError ||
        PROFILE_SECURITY_ERROR_CODES.has(code) ||
        code === "FORBIDDEN_ROLE" ||
        code === "FORBIDDEN_TENANT_ACCESS" ||
        code === "TENANT_OVERWRITE_FORBIDDEN" ||
        code === "TENANT_ISOLATION_VIOLATION" ||
        code === "IDENTITY_SPOOFING_DETECTED"
      ) {
        return res.status(error instanceof ServerProfileVerificationError ? error.statusCode : 403).json({
          success: false,
          error: code,
          code,
          message:
            PROFILE_SECURITY_ERROR_CODES.has(code) || error instanceof ServerProfileVerificationError
              ? error?.message || "Operational profile security validation failed."
              : code === "FORBIDDEN_ROLE"
              ? "Your role is not authorized to auto-provision tills."
              : code === "TENANT_OVERWRITE_FORBIDDEN"
              ? "Target till or safe identifier is already bound to another tenant."
              : "Cross-tenant till provisioning is forbidden."
        });
      }
      if (
        code === "INVALID_BUSINESS_ID" ||
        code === "INVALID_PROVISIONING_PARAMS" ||
        code === "MALFORMED_EXISTING_DOCUMENT" ||
        code === "MISSING_ACCOUNT_MAPPING" ||
        code === "CURRENCY_ACCOUNT_MISMATCH" ||
        code === "INVALID_SAFE_ACCOUNT"
      ) {
        return res.status(400).json({
          success: false,
          error: code,
          code,
          message: "Invalid or malformed till provisioning parameters."
        });
      }
      return res.status(500).json({
        success: false,
        error: "INTERNAL_SERVER_ERROR",
        message: "Failed to auto-provision tills."
      });
    }
  });

  const mapCashContainerErrorToStatus = (code: string): number => {
    if (code === "UNAUTHENTICATED" || code === "UNAUTHORIZED") return 401;
    if (
      code === "USER_INACTIVE" ||
      code === "ACCOUNT_INACTIVE" ||
      code === "INACTIVE_ACTOR" ||
      code === "FORBIDDEN_ROLE" ||
      code === "FORBIDDEN_OPERATIONAL_PROFILE" ||
      code === "OPERATION_FORBIDDEN_FOR_PROFILE" ||
      code === "CLIENT_ACCOUNT_OVERRIDE_FORBIDDEN" ||
      code === "FORBIDDEN_TENANT_ACCESS" ||
      code === "FORBIDDEN_BRANCH_ACCESS" ||
      code === "BRANCH_MISMATCH" ||
      code === "MISSING_BRANCH_SCOPE" ||
      code === "PRIVILEGE_ESCALATION_DETECTED" ||
      code === "ROLE_SPOOFING_DETECTED" ||
      code === "TENANT_ISOLATION_VIOLATION" ||
      code === "CLIENT_BALANCE_MUTATION_FORBIDDEN" ||
      code === "TILL_ASSIGNED_TO_ANOTHER_TELLER" ||
      code === "MISSING_OPERATIONAL_PROFILE" ||
      code === "INVALID_OPERATIONAL_PROFILE" ||
      code === "RETIRED_OPERATIONAL_PROFILE" ||
      code === "FORBIDDEN_ROLE_PROFILE_COMBINATION" ||
      code === "CONFLICTING_OPERATIONAL_PROFILE_FIELDS" ||
      code === "FORBIDDEN_TELLER_COMMERCIAL_ACCESS"
    ) {
      return 403;
    }
    if (
      code === "TILL_NOT_FOUND" ||
      code === "TRANSACTION_TYPE_NOT_FOUND" ||
      code === "SAFE_MANAGER_NOT_FOUND"
    ) return 404;
    if (
      code === "TILL_ALREADY_OPEN" ||
      code === "TILL_LOCKED" ||
      code === "TILL_NOT_OPEN" ||
      code === "TILL_UNASSIGNED" ||
      code === "TILL_SESSION_CONFLICT" ||
      code === "TILL_SESSION_INACTIVE" ||
      code === "TILL_SESSION_NOT_FOUND" ||
      code === "ACCOUNTING_PERIOD_CLOSED" ||
      code === "TRANSACTION_TYPE_INACTIVE" ||
      code === "INTERNAL_TRANSFER_WORKFLOW_REQUIRED" ||
      code === "TILL_OPEN_REASSIGN_FORBIDDEN" ||
      code === "DUPLICATE_CURRENCY_ASSIGNMENT" ||
      code === "INSUFFICIENT_TILL_BALANCE" ||
      code === "INSUFFICIENT_AVAILABLE_BALANCE" ||
      code === "SAFE_PENDING_TRANSFERS_BLOCKADE" ||
      code === "SAFE_MANAGER_INACTIVE" ||
      code === "IDEMPOTENCY_ACTOR_MISMATCH" ||
      code === "IDEMPOTENCY_OPERATION_MISMATCH" ||
      code === "IDEMPOTENCY_PAYLOAD_MISMATCH" ||
      code === "IDEMPOTENCY_CONCURRENT_IN_PROGRESS"
    ) {
      return 409;
    }
    if (code === "RESOURCE_EXHAUSTED" || code === "FIRESTORE_QUOTA_EXCEEDED") {
      return 429;
    }
    if (
      code.startsWith("FORENSIC_") ||
      code === "AUTH_VERIFICATION_UNAVAILABLE" ||
      code === "TILL_AUTHORIZATION_UNAVAILABLE" ||
      code === "TILL_BALANCE_CALCULATION_FAILED" ||
      code === "TILL_STATEMENT_CALCULATION_FAILED" ||
      code === "TILL_OPERATIONAL_CONTEXT_FAILED" ||
      code === "FIRESTORE_PERMISSION_DENIED" ||
      code === "WIF_AUTH_FAILED" ||
      code === "VERCEL_WIF_OIDC_UNAVAILABLE" ||
      code === "VERCEL_WIF_TOKEN_EXCHANGE_FAILED" ||
      code === "VERCEL_WIF_TOKEN_ERROR" ||
      code === "FIREBASE_ADMIN_INVALID_WIF_CONFIG" ||
      code === "FIREBASE_ADMIN_CREDENTIALS_UNAVAILABLE" ||
      code === "FIREBASE_ADMIN_INCOMPLETE_ENV" ||
      code === "FIREBASE_ADMIN_INIT_ERROR" ||
      code === "FIREBASE_ADMIN_INVALID_KEY_FORMAT" ||
      code === "FIREBASE_ADMIN_INVALID_SERVICE_ACCOUNT_KEY" ||
      code === "FIREBASE_ADMIN_PROJECT_MISMATCH" ||
      code === "ADC_INITIALIZATION_FAILED" ||
      code === "FIRESTORE_DATABASE_ID_REQUIRED" ||
      code === "NETWORK_UNAVAILABLE"
    ) {
      return 503;
    }
    return 400;
  };

  const respondCashContainerRouteError = (
    res: express.Response,
    error: any,
    fallbackCode: string,
    fallbackMessage: string
  ) => {
    const classified = classifyFirebaseBackendError(error, { quotaHttpStatus: 429 });
    if (classified.isInfrastructureError) {
      console.error(
        `[CashRoute] ${classified.httpStatus} category=${classified.category} code=${classified.code} detail=${classified.sanitizedLogDetail}`
      );
      return res.status(mapCashContainerErrorToStatus(classified.code)).json({
        success: false,
        error: classified.code,
        code: classified.code,
        category: classified.category,
        message: classified.message
      });
    }
    const code = typeof error?.code === "string" && error.code ? error.code : fallbackCode;
    return res.status(mapCashContainerErrorToStatus(code)).json({
      success: false,
      error: code,
      code,
      category: classified.category,
      message: error?.message || fallbackMessage
    });
  };

  const getCashIdempotencyKey = (req: AuthenticatedRequest): string => {
    const hdr = req.headers["x-idempotency-key"];
    if (typeof hdr === "string" && hdr.trim()) return hdr.trim();
    if (typeof req.body?.idempotencyKey === "string" && req.body.idempotencyKey.trim()) {
      return req.body.idempotencyKey.trim();
    }
    return "";
  };

  // P0-2.3: Backend-owned Cash Till Upsert
  app.post("/api/cash/tills", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await CashContainerAdminService.upsertTill({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: getCashIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "CASH_TILL_UPSERT_FAILED";
      return res.status(mapCashContainerErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to save cash till."
      });
    }
  });

  // P0-2.3: Backend-owned Cash Till Assignment
  app.post("/api/cash/tills/:tillId/assign", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await CashContainerAdminService.assignTillTeller({
        adminDb: getAdminFirestore(),
        actor: req.user,
        tillId: req.params.tillId,
        idempotencyKey: getCashIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "CASH_TILL_ASSIGN_FAILED";
      return res.status(mapCashContainerErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to assign cash till."
      });
    }
  });

  // V2: Authoritative Server-Side Till Balance (GL + pending_reserved + available_balance)
  // Gate TILL-02A (P0-4): Active unique session (FTDS) required; device check intentionally NOT enforced on read-only GETs
  // so authorized consultation sessions remain usable while unauthenticated/revoked/stale sessions are rejected (401).
  app.get("/api/cash/tills/:tillId/balance", authenticateToken, requireActiveUniqueSession, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      const businessId =
        typeof req.query.businessId === "string"
          ? req.query.businessId.trim()
          : typeof req.headers["x-business-id"] === "string"
          ? req.headers["x-business-id"].trim()
          : undefined;
      const balance = await CashContainerAdminService.getTillBalance({
        adminDb: getAdminFirestore(),
        actor: req.user,
        tillId: req.params.tillId,
        businessId
      });
      return res.status(200).json({ success: true, ...balance });
    } catch (error: any) {
      return respondCashContainerRouteError(
        res,
        error,
        "TILL_BALANCE_CALCULATION_FAILED",
        "Failed to calculate till balance."
      );
    }
  });

  // V2: Authoritative Server-Side Till Statement (paginated >1,000 rows, independent display filter, Haiti timezone)
  // Gate TILL-02A (P0-4): Active unique session (FTDS) required; device check intentionally NOT enforced on read-only GETs.
  app.get("/api/cash/tills/:tillId/statement", authenticateToken, requireActiveUniqueSession, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      const businessId =
        typeof req.query.businessId === "string"
          ? req.query.businessId.trim()
          : typeof req.headers["x-business-id"] === "string"
          ? req.headers["x-business-id"].trim()
          : undefined;
      const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : undefined;
      const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : undefined;
      const sourceFilter =
        typeof req.query.sourceFilter === "string"
          ? (req.query.sourceFilter.trim().toUpperCase() as any)
          : undefined;
      const page = req.query.page !== undefined ? Number(req.query.page) : undefined;
      const pageSize = req.query.pageSize !== undefined ? Number(req.query.pageSize) : undefined;
      const cursor = typeof req.query.cursor === "string" ? req.query.cursor.trim() : undefined;
      const includePeriodComparison =
        req.query.includePeriodComparison === "true" || req.query.includePeriodComparison === "1";

      const statement = await CashContainerAdminService.getTillStatement({
        adminDb: getAdminFirestore(),
        actor: req.user,
        tillId: req.params.tillId,
        businessId,
        startDate,
        endDate,
        sourceFilter,
        page,
        pageSize,
        cursor,
        includePeriodComparison
      });
      return res.status(200).json({ success: true, statement });
    } catch (error: any) {
      return respondCashContainerRouteError(
        res,
        error,
        "TILL_STATEMENT_CALCULATION_FAILED",
        "Failed to generate till statement."
      );
    }
  });

  // Unified Operational Cashier Context (server-verified till, session, role/profile, allowed catalog & accounting preview)
  // Gate TILL-02A (P0-4): Active unique session (FTDS) required; device check intentionally NOT enforced on read-only GETs.
  app.get("/api/cash/tills/:tillId/operational-context", authenticateToken, requireActiveUniqueSession, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      const businessId =
        typeof req.query.businessId === "string"
          ? req.query.businessId.trim()
          : typeof req.headers["x-business-id"] === "string"
          ? req.headers["x-business-id"].trim()
          : undefined;
      const context = await CashContainerAdminService.getTillOperationalContext({
        adminDb: getAdminFirestore(),
        actor: req.user,
        tillId: req.params.tillId,
        businessId
      });
      return res.status(200).json({ success: true, context });
    } catch (error: any) {
      const rawMsg = String(error?.message || "");
      const isQuota =
        error?.code === 8 ||
        String(error?.code || "").toLowerCase().includes("resource-exhausted") ||
        rawMsg.toLowerCase().includes("quota");
      const code = isQuota ? "RESOURCE_EXHAUSTED" : error?.code || "TILL_OPERATIONAL_CONTEXT_FAILED";
      return res.status(mapCashContainerErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: isQuota
          ? "Service Firestore temporairement saturé (quota atteint). Veuillez réessayer dans un instant."
          : error?.message || "Impossible de charger le contexte opérationnel de la caisse."
      });
    }
  });

  // P0-2.3: Backend-owned Branch Safe Upsert
  app.post("/api/cash/safes", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await CashContainerAdminService.upsertSafe({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: getCashIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "BRANCH_SAFE_UPSERT_FAILED";
      return res.status(mapCashContainerErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to save branch safe."
      });
    }
  });

  // P0-2.7: Backend-owned Cash Settlement Upsert
  app.post("/api/cash/settlements", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await CashContainerAdminService.saveSettlement({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: getCashIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "CASH_SETTLEMENT_SAVE_FAILED";
      return res.status(mapCashContainerErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to save cash settlement."
      });
    }
  });

  // P0-2.3: Backend-owned Till Session Opening
  app.post("/api/cash/sessions/open", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await CashContainerAdminService.openTillSession({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: getCashIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "TILL_SESSION_OPEN_FAILED";
      return res.status(mapCashContainerErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to open till session."
      });
    }
  });

  // P0-2.3: Backend-owned Teller Cash Operation (WP-B16)
  app.post("/api/cash/teller-transactions", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await CashContainerAdminService.postTellerCashOperation({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: getCashIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
    } catch (error: any) {
      const rawMsg = String(error?.message || "");
      const isQuota =
        error?.code === 8 ||
        String(error?.code || "").toLowerCase().includes("resource-exhausted") ||
        rawMsg.toLowerCase().includes("quota");
      const code = isQuota ? "RESOURCE_EXHAUSTED" : error?.code || "TELLER_CASH_OPERATION_FAILED";
      return res.status(mapCashContainerErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: isQuota
          ? "Service Firestore temporairement saturé (quota atteint). Aucune écriture partielle effectuée — veuillez réessayer."
          : error?.message || "Failed to post teller cash operation."
      });
    }
  });

  // API endpoint: Transactional Server-Side Till Session Closure (Phase D3 / D3.1)
  app.post("/api/cash/sessions/close", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    const body = req.body || {};
    let resolvedBusinessId: string | null = null;
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      if (
        (body.businessId !== undefined && typeof body.businessId !== "string") ||
        (body.business_id !== undefined && typeof body.business_id !== "string")
      ) {
        return res.status(400).json({
          success: false,
          error: "INVALID_BUSINESS_ID",
          message: "businessId and business_id must be valid strings when provided."
        });
      }

      const businessId = resolveServerRouteTenant(req, res, body.businessId);
      if (!businessId) return;
      resolvedBusinessId = businessId;

      const userRole = (req.user.role || "").trim().toUpperCase();
      const effectiveRole = req.user.isSuperAdmin ? "SUPER_ADMIN" : userRole;

      // D3.1-A: Strict operator identity enforcement — never trust client-supplied operatorId
      if (
        body.operatorId !== undefined &&
        body.operatorId !== null &&
        (typeof body.operatorId !== "string" ||
          (body.operatorId.trim() !== "" && body.operatorId.trim() !== req.user.uid))
      ) {
        await TillSessionAdminService.recordAdminForensicEvent(getAdminFirestore(), {
          businessId,
          actorId: req.user.uid,
          actorName: req.user.email || req.user.uid,
          actorRole: effectiveRole,
          action: "TILL_SESSION_CLOSE_REFUSED",
          sessionId: typeof body.sessionId === "string" ? body.sessionId : "UNKNOWN",
          tillId: typeof body.tillId === "string" ? body.tillId : undefined,
          result: "REFUSED",
          errorCode: "IDENTITY_SPOOFING_DETECTED",
          details: `Tentative d'usurpation d'identité bloquée sur /api/cash/sessions/close : operatorId fourni (${String(body.operatorId)}) différent de req.user.uid (${req.user.uid}).`
        });
        return res.status(403).json({
          success: false,
          error: "IDENTITY_SPOOFING_DETECTED",
          code: "IDENTITY_SPOOFING_DETECTED",
          message: "operatorId must match the authenticated user."
        });
      }

      const closeProfileInfo = extractRawOperationalProfileFromRecord(body);
      if (closeProfileInfo.conflict) {
        await TillSessionAdminService.recordAdminForensicEvent(getAdminFirestore(), {
          businessId,
          actorId: req.user.uid,
          actorName: req.user.email || req.user.uid,
          actorRole: effectiveRole,
          action: "TILL_SESSION_CLOSE_REFUSED",
          sessionId: typeof body.sessionId === "string" ? body.sessionId : "UNKNOWN",
          tillId: typeof body.tillId === "string" ? body.tillId : undefined,
          result: "REFUSED",
          errorCode: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          details: "Conflicting operational_profile and operationalProfile fields on /api/cash/sessions/close."
        });
        return res.status(403).json({
          success: false,
          error: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          code: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          message: "Conflicting operational_profile and operationalProfile fields."
        });
      }

      const operatorId = req.user.uid;
      const operatorName =
        typeof body.operatorName === "string" && body.operatorName.trim()
          ? body.operatorName.trim()
          : req.user.email || req.user.uid;

      const adminDb = getAdminFirestore();
      const result = await TillSessionAdminService.closeSessionWithAdmin(adminDb, {
        sessionId: body.sessionId,
        tillId: body.tillId,
        businessId,
        currency: body.currency,
        actualClosingCents: body.actualClosingCents,
        denominationBreakdown: body.denominationBreakdown,
        operatorId,
        operatorName,
        operatorRole: effectiveRole,
        operatorBranchId: req.user.branch_id,
        claimedOperatorRole: body.operatorRole ?? body.claimedRole,
        claimedOperatorProfile: body.operatorProfile ?? body.claimedProfile ?? closeProfileInfo.rawValue,
        authenticatedUid: req.user.uid,
        notes: body.notes,
        remitToSafeId: body.remitToSafeId,
        remitAmountCents: body.remitAmountCents,
        idempotencyKey: body.idempotencyKey
      });

      return res.json({
        success: true,
        businessId,
        ...result
      });
    } catch (error: any) {
      serverError("[Cash Session Close API] Error:", error);
      const code = error?.code || "";
      if (
        req.user &&
        (error instanceof ServerProfileVerificationError ||
          PROFILE_SECURITY_ERROR_CODES.has(code) ||
          code === "TENANT_ISOLATION_VIOLATION" ||
          code === "FORBIDDEN_TENANT_ACCESS" ||
          code === "FORBIDDEN_ROLE" ||
          code === "UNAUTHORIZED_SESSION_OPERATOR" ||
          code === "IDENTITY_SPOOFING_DETECTED")
      ) {
        await TillSessionAdminService.recordAdminForensicEvent(getAdminFirestore(), {
          businessId: resolvedBusinessId || req.user.business_id || "UNKNOWN",
          actorId: req.user.uid,
          actorName: req.user.email || req.user.uid,
          actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : (req.user.role || "USER").trim().toUpperCase(),
          action: "TILL_SESSION_CLOSE_REFUSED",
          sessionId: typeof body.sessionId === "string" ? body.sessionId : "UNKNOWN",
          tillId: typeof body.tillId === "string" ? body.tillId : undefined,
          result: "REFUSED",
          errorCode: code,
          details: `Refus de sécurité lors de la clôture de session [${String(body.sessionId || "UNKNOWN")}] (${code}).`
        });
      }
      if (code === "SESSION_NOT_FOUND" || code === "TILL_NOT_FOUND") {
        return res.status(404).json({
          success: false,
          error: code,
          code,
          message: "Requested till session or till does not exist."
        });
      }
      if (error instanceof ServerProfileVerificationError && error.statusCode === 503) {
        return res.status(503).json({
          success: false,
          error: error.code,
          code: error.code,
          message: error.message
        });
      }
      if (
        error instanceof ServerProfileVerificationError ||
        PROFILE_SECURITY_ERROR_CODES.has(code) ||
        code === "TENANT_ISOLATION_VIOLATION" ||
        code === "BRANCH_ISOLATION_VIOLATION" ||
        code === "FORBIDDEN_TENANT_ACCESS" ||
        code === "FORBIDDEN_ROLE" ||
        code === "UNAUTHORIZED_SESSION_OPERATOR" ||
        code === "IDENTITY_SPOOFING_DETECTED"
      ) {
        return res.status(error instanceof ServerProfileVerificationError ? error.statusCode : 403).json({
          success: false,
          error: code,
          code,
          message: error?.message || "Forbidden session closure operation."
        });
      }
      if (
        code === "SESSION_ALREADY_CLOSED" ||
        code === "SESSION_NOT_ACTIVE" ||
        code === "TILL_NOT_OPEN" ||
        code === "ACTIVE_SESSION_MISMATCH" ||
        code === "DUPLICATE_VARIANCE_GL_ENTRY" ||
        code === "DUPLICATE_REMITTANCE_TRANSFER" ||
        code === "PENDING_TRANSFERS_BLOCKADE" ||
        code === "CONCURRENT_CLOSURE_CONFLICT" ||
        code === "TILL_BALANCE_DIVERGENCE" ||
        code === "SAFE_NOT_ACTIVE" ||
        code === "INSUFFICIENT_AVAILABLE_BALANCE"
      ) {
        return res.status(409).json({
          success: false,
          error: code,
          code,
          message:
            typeof error?.message === "string" && error.message.trim()
              ? error.message
              : "Session closure conflict or pending operations detected."
        });
      }
      if (
        code === "INVALID_SESSION_ID" ||
        code === "INVALID_CLOSING_AMOUNT" ||
        code === "INVALID_DENOMINATION_BREAKDOWN" ||
        code === "INVALID_DENOMINATION" ||
        code === "INVALID_DENOMINATION_COUNT" ||
        code === "DENOMINATION_TOTAL_MISMATCH" ||
        code === "CURRENCY_MISMATCH" ||
        code === "CURRENCY_ACCOUNT_MISMATCH" ||
        code === "UNSUPPORTED_CURRENCY" ||
        code === "VARIANCE_JUSTIFICATION_REQUIRED" ||
        code === "SESSION_TILL_MISMATCH" ||
        code === "MALFORMED_SESSION_TENANT" ||
        code === "INVALID_OPENING_BALANCE" ||
        code === "CORRUPT_MOVEMENT_AMOUNT" ||
        code === "INVALID_MOVEMENT_FLOW" ||
        code === "NEGATIVE_EXPECTED_BALANCE" ||
        code === "INVALID_TILL_BALANCE" ||
        code === "INVALID_VARIANCE_LEDGER_ENTRY" ||
        code === "MISSING_VARIANCE_ACCOUNT" ||
        code === "MISSING_BRANCH_SCOPE" ||
        code === "REMITTANCE_SAFE_NOT_FOUND" ||
        code === "INVALID_REMITTANCE_SAFE_ID" ||
        code === "INVALID_REMITTANCE_AMOUNT"
      ) {
        return res.status(400).json({
          success: false,
          error: code,
          code,
          message:
            typeof error?.message === "string" && error.message.trim()
              ? error.message
              : "Invalid or inconsistent session closure parameters."
        });
      }
      return res.status(500).json({
        success: false,
        error: "INTERNAL_SERVER_ERROR",
        message: "Failed to close till session."
      });
    }
  });

  // API endpoint: Transactional Server-Side Till Session Reopen (Phase D3 / D3.1)
  app.post("/api/cash/sessions/reopen", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("cashManagement"), async (req: AuthenticatedRequest, res) => {
    const body = req.body || {};
    let resolvedBusinessId: string | null = null;
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      if (
        (body.businessId !== undefined && typeof body.businessId !== "string") ||
        (body.business_id !== undefined && typeof body.business_id !== "string")
      ) {
        return res.status(400).json({
          success: false,
          error: "INVALID_BUSINESS_ID",
          message: "businessId and business_id must be valid strings when provided."
        });
      }

      const businessId = resolveServerRouteTenant(req, res, body.businessId);
      if (!businessId) return;
      resolvedBusinessId = businessId;

      const userRole = (req.user.role || "").trim().toUpperCase();
      const effectiveRole = req.user.isSuperAdmin ? "SUPER_ADMIN" : userRole;

      if (
        body.approverId !== undefined &&
        body.approverId !== null &&
        (typeof body.approverId !== "string" ||
          (body.approverId.trim() !== "" && body.approverId.trim() !== req.user.uid))
      ) {
        await TillSessionAdminService.recordAdminForensicEvent(getAdminFirestore(), {
          businessId,
          actorId: req.user.uid,
          actorName: req.user.email || req.user.uid,
          actorRole: effectiveRole,
          action: "TILL_SESSION_REOPEN_REFUSED",
          sessionId: typeof body.previousSessionId === "string" ? body.previousSessionId : "UNKNOWN",
          tillId: typeof body.tillId === "string" ? body.tillId : undefined,
          result: "REFUSED",
          errorCode: "IDENTITY_SPOOFING_DETECTED",
          details: `Tentative d'usurpation d'identité bloquée sur /api/cash/sessions/reopen : approverId fourni (${String(body.approverId)}) différent de req.user.uid (${req.user.uid}).`
        });
        return res.status(403).json({
          success: false,
          error: "IDENTITY_SPOOFING_DETECTED",
          code: "IDENTITY_SPOOFING_DETECTED",
          message: "approverId must match the authenticated user."
        });
      }

      const reopenProfileInfo = extractRawOperationalProfileFromRecord(body);
      if (reopenProfileInfo.conflict) {
        await TillSessionAdminService.recordAdminForensicEvent(getAdminFirestore(), {
          businessId,
          actorId: req.user.uid,
          actorName: req.user.email || req.user.uid,
          actorRole: effectiveRole,
          action: "TILL_SESSION_REOPEN_REFUSED",
          sessionId: typeof body.previousSessionId === "string" ? body.previousSessionId : "UNKNOWN",
          tillId: typeof body.tillId === "string" ? body.tillId : undefined,
          result: "REFUSED",
          errorCode: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          details: "Conflicting operational_profile and operationalProfile fields on /api/cash/sessions/reopen."
        });
        return res.status(403).json({
          success: false,
          error: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          code: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          message: "Conflicting operational_profile and operationalProfile fields."
        });
      }

      const adminDb = getAdminFirestore();
      const result = await TillSessionAdminService.reopenSessionWithAdmin(adminDb, {
        tillId: body.tillId,
        previousSessionId: body.previousSessionId,
        businessId,
        requesterId: body.requesterId,
        requesterName: body.requesterName,
        approverId: req.user.uid,
        approverName: body.approverName || req.user.email || req.user.uid,
        approverRole: effectiveRole,
        approverBranchId: req.user.branch_id,
        claimedApproverRole: body.approverRole ?? body.claimedRole,
        claimedApproverProfile: body.approverProfile ?? body.claimedProfile ?? reopenProfileInfo.rawValue,
        authenticatedApproverUid: req.user.uid,
        reason: body.reason,
        idempotencyKey: body.idempotencyKey
      });

      return res.json({
        success: true,
        businessId,
        ...result
      });
    } catch (error: any) {
      serverError("[Cash Session Reopen API] Error:", error);
      const code = error?.code || "";
      if (req.user && code) {
        await TillSessionAdminService.recordAdminForensicEvent(getAdminFirestore(), {
          businessId: resolvedBusinessId || req.user.business_id || "UNKNOWN",
          actorId: req.user.uid,
          actorName: req.user.email || req.user.uid,
          actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : (req.user.role || "USER").trim().toUpperCase(),
          action: "TILL_SESSION_REOPEN_REFUSED",
          sessionId: typeof body.previousSessionId === "string" ? body.previousSessionId : "UNKNOWN",
          tillId: typeof body.tillId === "string" ? body.tillId : undefined,
          result: "REFUSED",
          errorCode: code,
          details: `Refus lors de la tentative de réouverture de la session [${String(body.previousSessionId || "UNKNOWN")}] (${code}).`
        });
      }
      if (
        code === "TILL_NOT_FOUND" ||
        code === "PREVIOUS_SESSION_NOT_FOUND" ||
        code === "REQUESTER_NOT_FOUND"
      ) {
        return res.status(404).json({
          success: false,
          error: code,
          code,
          message: "Requested till, previous session, or requester does not exist."
        });
      }
      if (error instanceof ServerProfileVerificationError && error.statusCode === 503) {
        return res.status(503).json({
          success: false,
          error: error.code,
          code: error.code,
          message: error.message
        });
      }
      if (
        error instanceof ServerProfileVerificationError ||
        PROFILE_SECURITY_ERROR_CODES.has(code) ||
        code === "TENANT_ISOLATION_VIOLATION" ||
        code === "FORBIDDEN_TENANT_ACCESS" ||
        code === "FORBIDDEN_ROLE" ||
        code === "UNAUTHORIZED_APPROVER" ||
        code === "MAKER_CHECKER_VIOLATION" ||
        code === "IDENTITY_SPOOFING_DETECTED" ||
        code === "INACTIVE_REQUESTER" ||
        code === "UNAUTHORIZED_REQUESTER_ROLE"
      ) {
        return res.status(error instanceof ServerProfileVerificationError ? error.statusCode : 403).json({
          success: false,
          error: code,
          code,
          message: error?.message || "Forbidden session reopen operation."
        });
      }
      if (
        code === "SESSION_ALREADY_REOPENED" ||
        code === "SESSION_NOT_CLOSED" ||
        code === "TILL_ALREADY_OPEN" ||
        code === "CONCURRENT_CLOSURE_CONFLICT"
      ) {
        return res.status(409).json({
          success: false,
          error: code,
          code,
          message: "Session cannot be reopened in its current state."
        });
      }
      if (
        code === "INVALID_TILL_ID" ||
        code === "INVALID_SESSION_ID" ||
        code === "INVALID_REQUESTER_ID" ||
        code === "REOPEN_REASON_REQUIRED" ||
        code === "SESSION_TILL_MISMATCH"
      ) {
        return res.status(400).json({
          success: false,
          error: code,
          code,
          message: "Invalid session reopen parameters."
        });
      }
      return res.status(500).json({
        success: false,
        error: "INTERNAL_SERVER_ERROR",
        message: "Failed to reopen till session."
      });
    }
  });

  // API endpoint: Enterprise Provisioning (Bypasses rules, updates claims)
  app.post("/api/provisioning/create-business", authenticateIdentityOnly, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const { founder, businessName, options } = req.body || {};
      if (!businessName || !String(businessName).trim()) {
        return res.status(400).json({ error: "INVALID_REQUEST", message: "Missing business name." });
      }

      // Reject spoofing of founder UID or email
      if (founder?.uid && founder.uid !== req.user.uid) {
        return res.status(403).json({
          error: "IDENTITY_SPOOFING_DETECTED",
          message: "founder.uid must match the authenticated user."
        });
      }

      const tokenEmail = (req.user.email || "").toLowerCase().trim();
      const bodyEmail = (founder?.email || "").toLowerCase().trim();
      if (tokenEmail && bodyEmail && tokenEmail !== bodyEmail) {
        return res.status(403).json({
          error: "IDENTITY_SPOOFING_DETECTED",
          message: "founder.email must match the authenticated user email."
        });
      }

      // Prevent users already bound to an active tenant (via Custom Claims or Firestore) from provisioning a second tenant (D1.1-R-02)
      const targetBizId =
        typeof options?.businessId === "string" && options.businessId.trim()
          ? options.businessId.trim()
          : `biz_${req.user.uid}`;

      if (
        req.user.business_id &&
        !isInvalidTenantId(req.user.business_id) &&
        !req.user.isSuperAdmin &&
        targetBizId !== req.user.business_id
      ) {
        return res.status(403).json({
          error: "USER_ALREADY_BOUND_TO_TENANT",
          message: "Authenticated user is already bound to another tenant."
        });
      }

      const verifiedFounder = {
        uid: req.user.uid,
        email: tokenEmail || bodyEmail,
        name: founder?.name || tokenEmail.split("@")[0] || "Propriétaire",
        existingBusinessId: req.user.business_id,
        isSuperAdmin: req.user.isSuperAdmin
      };

      if (!verifiedFounder.email) {
        return res.status(400).json({
          error: "MISSING_FOUNDER_EMAIL",
          message: "A valid founder email is required."
        });
      }

      // Perform atomic server provisioning
      const result = await ServerProvisioningService.provision(
        verifiedFounder,
        String(businessName).trim(),
        options || {}
      );

      console.log(`[Provisioning API] Successfully provisioned business ${result.businessId} for user ${verifiedFounder.uid}`);

      res.json({
        success: true,
        businessId: result.businessId,
        employeeId: result.employeeId
      });
    } catch (error: any) {
      console.error("[Provisioning API] Error:", error);
      const msg = error?.message || "";
      if (
        msg === "TENANT_OVERWRITE_FORBIDDEN" ||
        msg === "USER_ALREADY_BOUND_TO_TENANT"
      ) {
        return res.status(403).json({ error: msg, code: msg });
      }
      if (msg === "BUSINESS_ALREADY_EXISTS") {
        return res.status(409).json({ error: msg, code: msg });
      }
      if (msg === "INVALID_BUSINESS_ID" || msg === "INVALID_PROVISIONING_PARAMS") {
        return res.status(400).json({ error: msg, code: msg });
      }
      res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        code: "INTERNAL_ERROR",
        message: "Failed to provision business."
      });
    }
  });

  // API endpoint: Business Activation (Phase 2 - Superadmin Only)
  app.post("/api/provisioning/activate-business", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireSuperAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const { businessId } = req.body || {};
      if (!businessId) {
        return res.status(400).json({ error: "Missing businessId" });
      }
      
      // Enforce actor identity EXCLUSIVELY from verified Bearer token
      const actor = {
        uid: req.user!.uid,
        email: req.user!.email || ""
      };

      await BusinessActivationService.activate(businessId, actor);
      res.json({ success: true });
    } catch (error: any) {
      console.error("[Activation API] Error:", error);
      res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Failed to activate business."
      });
    }
  });

  // API endpoint: Send Colleague Invitation
  app.post("/api/invitations/send", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const {
        businessId: bodyBizId,
        email,
        role,
        sender,
        employeeId,
        branchId,
        departmentId,
        permissions,
        firebaseUid,
        name: recipientName
      } = req.body || {};
      if (sender?.uid && sender.uid !== req.user.uid) {
        return res.status(403).json({
          error: "IDENTITY_SPOOFING_DETECTED",
          message: "sender.uid must match the authenticated user."
        });
      }

      const businessId = resolveServerRouteTenant(req, res, bodyBizId);
      if (!businessId) return;

      const senderRole = (req.user.role || "").trim().toUpperCase();

      if (!email || !String(email).trim()) {
        return res.status(400).json({ error: "MISSING_INVITATION_DETAILS", message: "Missing recipient email." });
      }

      const inviteProfileInfo = extractRawOperationalProfileFromRecord(req.body || {});
      if (inviteProfileInfo.conflict) {
        return res.status(403).json({
          error: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          code: "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
          message: "Conflicting operational_profile and operationalProfile fields."
        });
      }

      const roleValidation = validateInviteRoleAssignment({
        senderRole,
        senderIsSuperAdmin: req.user.isSuperAdmin,
        targetRole: role,
        operationalProfile: inviteProfileInfo.rawValue,
        allowLegacyBarberAlias: false
      });
      if (!roleValidation.valid) {
        return res.status(403).json({
          error: roleValidation.code,
          code: roleValidation.code,
          message: roleValidation.reason
        });
      }
      const targetRole = roleValidation.targetRole;
      const compat = { normalizedProfile: roleValidation.normalizedProfile };

      const verifiedSender = {
        uid: req.user.uid,
        name: sender?.name || req.user.email || req.user.uid,
        role: senderRole,
        business_id: businessId,
        isSuperAdmin: req.user.isSuperAdmin
      };

      // Gate 22: Non-destructive employee seat quota enforcement (blocks new invitations over quota without touching existing data)
      if (!req.user.isSuperAdmin && senderRole !== "SUPER_ADMIN") {
        try {
          const adminDb = getAdminFirestore();
          const empSnap = await adminDb
            .collection("employees")
            .where("business_id", "==", businessId)
            .get();
          const activeCount = empSnap.docs.filter((d) => {
            const data = d.data() as any;
            return data?.status !== "TERMINATED" && data?.isActive !== false;
          }).length;
          const quotaCheck = await enforceServerQuotaAllowance(
            adminDb,
            {
              uid: req.user.uid,
              email: req.user.email || "",
              role: senderRole,
              businessId,
              isSuperAdmin: req.user.isSuperAdmin
            },
            businessId,
            "maxEmployees",
            activeCount,
            1
          );
          if (!quotaCheck.allowed) {
            return res.status(quotaCheck.httpStatus).json({
              success: false,
              error: quotaCheck.error || "QUOTA_EXCEEDED",
              code: quotaCheck.error || "QUOTA_EXCEEDED",
              message: quotaCheck.message
            });
          }
        } catch (quotaErr) {
          console.warn("[/api/invitations/send] Quota check warning:", quotaErr);
        }
      }

      const result = await InvitationService.sendInvitationWithDetails(
        businessId,
        String(email).trim(),
        targetRole,
        verifiedSender,
        compat.normalizedProfile ?? undefined,
        {
          employeeId: typeof employeeId === "string" ? employeeId.trim() : undefined,
          branchId: typeof branchId === "string" ? branchId.trim() : undefined,
          departmentId: typeof departmentId === "string" ? departmentId.trim() : undefined,
          permissions: Array.isArray(permissions) ? permissions : undefined,
          firebaseUid: typeof firebaseUid === "string" ? firebaseUid.trim() : undefined,
          name: typeof recipientName === "string" ? recipientName.trim() : undefined
        }
      );
      res.json({
        success: true,
        inviteId: result.inviteId,
        deliveryStatus: result.deliveryStatus,
        deliveryProvider: result.deliveryProvider,
        deliveryError: result.deliveryError,
        expiresAt: result.expiresAt,
        invitedAt: result.invitedAt
      });
    } catch (error: any) {
      console.error("[Invitation API] Send Error:", error);
      const msg = error?.message || "";
      if (
        error instanceof ServerProfileVerificationError ||
        PROFILE_SECURITY_ERROR_CODES.has(msg) ||
        msg === "FORBIDDEN_TENANT_ACCESS" ||
        msg === "FORBIDDEN_ROLE" ||
        msg === "FORBIDDEN_ROLE_ASSIGNMENT"
      ) {
        return res.status(403).json({ error: msg, code: msg });
      }
      if (msg === "MISSING_INVITATION_DETAILS") {
        return res.status(400).json({ error: msg });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Failed to send invitation." });
    }
  });

  // API endpoint: Retrieve shareable acceptance link for an active invitation (OWNER/MANAGER/ADMIN/SUPER_ADMIN)
  app.get("/api/invitations/:inviteId/link", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const inviteId = String(req.params.inviteId || "").trim();
      const senderRole = (req.user.role || "").trim().toUpperCase();
      const result = await InvitationService.getInvitationShareableLink(inviteId, {
        uid: req.user.uid,
        role: senderRole,
        business_id: req.user.business_id,
        isSuperAdmin: req.user.isSuperAdmin
      });
      res.json({
        success: true,
        inviteId: result.inviteId,
        acceptUrl: result.acceptUrl,
        expiresAt: result.expiresAt,
        status: result.status
      });
    } catch (error: any) {
      const msg = String(error?.message || "");
      console.error("[Invitation API] Link Error:", msg || "unknown");
      if (msg === "INVALID_INVITATION_ID") {
        return res.status(400).json({ error: msg, code: msg, message: "Identifiant d'invitation invalide." });
      }
      if (msg === "FORBIDDEN_ROLE" || msg === "FORBIDDEN_TENANT_ACCESS") {
        return res.status(403).json({ error: msg, code: msg, message: "Accès refusé à ce lien d'invitation." });
      }
      if (msg === "INVITATION_NOT_FOUND") {
        return res.status(404).json({ error: msg, code: msg, message: "Invitation introuvable." });
      }
      if (msg === "INVITATION_EXPIRED") {
        return res.status(410).json({ error: msg, code: msg, message: "Cette invitation a expiré." });
      }
      if (
        msg === "INVITATION_REVOKED" ||
        msg === "INVITATION_ALREADY_ACCEPTED" ||
        msg === "INVITATION_NOT_PENDING"
      ) {
        return res.status(409).json({
          error: msg,
          code: msg,
          message: "Cette invitation n'est plus active."
        });
      }
      if (isAdminServiceUnavailableError(error)) {
        return res.status(503).json({
          error: "ADMIN_SERVICE_UNAVAILABLE",
          message: "Service temporairement indisponible."
        });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Impossible de générer le lien d'invitation." });
    }
  });

  // API endpoint: Resend an existing invitation with a fresh token and real email dispatch
  app.post("/api/invitations/:inviteId/resend", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const inviteId = String(req.params.inviteId || "").trim();
      const senderRole = (req.user.role || "").trim().toUpperCase();
      const result = await InvitationService.resendInvitationWithEmail(inviteId, {
        uid: req.user.uid,
        name: req.body?.senderName || req.user.email || req.user.uid,
        role: senderRole,
        business_id: req.user.business_id,
        isSuperAdmin: req.user.isSuperAdmin
      });
      res.json({
        success: true,
        inviteId: result.inviteId,
        email: result.email,
        deliveryStatus: result.deliveryStatus,
        deliveryProvider: result.deliveryProvider,
        deliveryError: result.deliveryError,
        expiresAt: result.expiresAt,
        invitedAt: result.invitedAt
      });
    } catch (error: any) {
      const msg = String(error?.message || "");
      console.error("[Invitation API] Resend Error:", msg || "unknown");
      if (msg === "INVALID_INVITATION_ID") {
        return res.status(400).json({ error: msg, code: msg });
      }
      if (msg === "FORBIDDEN_ROLE" || msg === "FORBIDDEN_TENANT_ACCESS") {
        return res.status(403).json({ error: msg, code: msg, message: "Accès refusé." });
      }
      if (msg === "INVITATION_NOT_FOUND") {
        return res.status(404).json({ error: msg, code: msg, message: "Invitation introuvable." });
      }
      if (
        msg === "INVITATION_REVOKED" ||
        msg === "INVITATION_ALREADY_ACCEPTED" ||
        msg === "INVITATION_NOT_PENDING"
      ) {
        return res.status(409).json({ error: msg, code: msg, message: "Cette invitation ne peut plus être relancée." });
      }
      if (isAdminServiceUnavailableError(error)) {
        return res.status(503).json({
          error: "ADMIN_SERVICE_UNAVAILABLE",
          message: "Service temporairement indisponible."
        });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Échec de la relance de l'invitation." });
    }
  });

  function isAdminServiceUnavailableError(error: any): boolean {
    const msg = String(error?.message || "");
    const code = error?.code;
    return (
      msg.includes("FIREBASE_ADMIN_") ||
      msg.includes("ADC_INITIALIZATION_FAILED") ||
      msg.includes("Could not load the default credentials") ||
      msg.includes("PERMISSION_DENIED") ||
      code === "unavailable" ||
      code === "deadline-exceeded" ||
      code === "permission-denied" ||
      code === "unauthenticated" ||
      code === 4 ||
      code === 7 ||
      code === 14 ||
      code === 16
    );
  }

  // Public API endpoint: Pre-authentication Invitation Lookup
  app.get("/api/invitations/lookup", async (req, res) => {
    try {
      const token = String(req.query.token || req.query.inviteId || "").trim();
      if (!token) {
        return res.status(400).json({ error: "MISSING_TOKEN", message: "Token or inviteId parameter is required." });
      }

      const invitation = await InvitationService.getInvitationPublicMetadata(token);
      if (!invitation) {
        return res.status(404).json({ error: "INVITATION_NOT_FOUND", message: "L'invitation demandée est introuvable." });
      }

      if (invitation.isExpired) {
        return res.status(410).json({
          error: "INVITATION_EXPIRED",
          message: "Cette invitation a expiré.",
          invitation
        });
      }

      if (invitation.status !== "PENDING" && invitation.status !== "SENT") {
        return res.status(409).json({
          error: "INVITATION_ALREADY_CONSUMED",
          message: "Cette invitation a déjà été utilisée ou annulée.",
          invitation
        });
      }

      res.json({ success: true, invitation });
    } catch (error: any) {
      const msg = String(error?.message || "");
      console.error("[Invitation API] Lookup Error:", msg || "unknown");
      if (isAdminServiceUnavailableError(error)) {
        return res.status(503).json({
          error: "ADMIN_SERVICE_UNAVAILABLE",
          message: "Service de vérification temporairement indisponible."
        });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Erreur lors de la vérification de l'invitation." });
    }
  });

  // API endpoint: Accept Colleague Invitation
  app.post("/api/invitations/accept", authenticateIdentityOnly, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const { inviteId, token, user } = req.body || {};
      const hasTokenField = token !== undefined;
      if (hasTokenField && (typeof token !== "string" || !token.trim())) {
        return res.status(400).json({ error: "INVALID_INVITATION_TOKEN", code: "INVALID_INVITATION_TOKEN", message: "Token d'invitation invalide." });
      }
      const cleanToken = typeof token === "string" ? token.trim() : undefined;
      const cleanInviteId = typeof inviteId === "string" ? inviteId.trim() : "";

      if (!cleanInviteId && !cleanToken) {
        return res.status(400).json({ error: "MISSING_INVITE_ID", message: "Missing inviteId or token." });
      }

      if (user?.uid && user.uid !== req.user.uid) {
        return res.status(403).json({
          error: "IDENTITY_SPOOFING_DETECTED",
          message: "user.uid must match the authenticated user."
        });
      }

      const tokenEmail = (req.user.email || "").toLowerCase().trim();
      if (!tokenEmail) {
        return res.status(403).json({
          error: "EMAIL_VERIFICATION_REQUIRED",
          message: "An email on the authentication token is required to accept an invitation."
        });
      }

      if (user?.email && String(user.email).toLowerCase().trim() !== tokenEmail) {
        return res.status(403).json({
          error: "IDENTITY_SPOOFING_DETECTED",
          message: "user.email must match the authenticated user email."
        });
      }

      const verifiedUser = {
        uid: req.user.uid,
        email: tokenEmail,
        name: user?.name || tokenEmail.split("@")[0] || "Collaborateur",
        emailVerified: req.user.emailVerified,
        existingBusinessId: req.user.business_id,
        isSuperAdmin: req.user.isSuperAdmin
      };

      const acceptance = await InvitationService.acceptInvitation(
        cleanInviteId,
        verifiedUser,
        cleanToken !== undefined ? { token: cleanToken } : undefined
      );
      res.json(acceptance);
    } catch (error: any) {
      const msg = String(error?.message || "");
      console.error("[Invitation API] Accept Error:", msg.replace(/tok_[A-Za-z0-9]+/gi, "[TOKEN_REDACTED]") || "unknown");
      if (msg === "CUSTOM_CLAIMS_SYNC_FAILED") {
        return res.status(502).json({
          error: "CUSTOM_CLAIMS_SYNC_FAILED",
          message: "Firestore profile created but Custom Claims sync failed. Reconciliation required."
        });
      }
      if (
        msg === "MISSING_ACCEPTANCE_DETAILS" ||
        msg === "INVALID_INVITATION_ID" ||
        msg === "INVALID_INVITATION_TOKEN"
      ) {
        return res.status(400).json({ error: msg, code: msg, message: "Invalid invitation identifier or token." });
      }
      if (
        error instanceof ServerProfileVerificationError ||
        PROFILE_SECURITY_ERROR_CODES.has(msg) ||
        msg === "INVITATION_RECIPIENT_MISMATCH" ||
        msg === "INVITATION_UID_MISMATCH" ||
        msg === "FORBIDDEN_ROLE" ||
        msg === "FORBIDDEN_ROLE_ASSIGNMENT" ||
        msg === "TENANT_CONFLICT_EXISTING_MEMBERSHIP" ||
        msg === "EMAIL_VERIFICATION_REQUIRED" ||
        msg === "INVALID_INVITATION_TENANT" ||
        msg === "BUSINESS_INACTIVE"
      ) {
        return res.status(403).json({ error: msg, code: msg });
      }
      if (msg === "INVITATION_NOT_FOUND" || msg === "BUSINESS_NOT_FOUND") {
        return res.status(404).json({ error: msg });
      }
      if (
        msg === "INVITATION_NOT_PENDING" ||
        msg === "INVITATION_EXPIRED" ||
        msg === "INVITATION_REVOKED" ||
        msg === "INVITATION_SUPERSEDED" ||
        msg === "INVITATION_TOKEN_INVALID"
      ) {
        return res.status(409).json({ error: msg, code: msg });
      }
      if (isAdminServiceUnavailableError(error)) {
        return res.status(503).json({
          error: "ADMIN_SERVICE_UNAVAILABLE",
          message: "Service d'invitation temporairement indisponible."
        });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Failed to accept invitation." });
    }
  });

  // API endpoint: Reconcile Custom Claims for Logged-In User
  app.post("/api/invitations/reconcile-claims", authenticateIdentityOnly, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const { targetUid } = req.body || {};
      const uidToReconcile = targetUid || req.user.uid;

      if (!req.user.isSuperAdmin && uidToReconcile !== req.user.uid) {
        return res.status(403).json({ error: "IDENTITY_SPOOFING_DETECTED", message: "Cannot reconcile claims for another user." });
      }

      const result = await InvitationService.reconcileCustomClaims(uidToReconcile, req.user);
      res.json({ success: true, ...result });
    } catch (error: any) {
      const msg = String(error?.message || "");
      console.error("[Invitation API] Claims Reconciliation Error:", msg || "unknown");
      if (msg === "UNAUTHORIZED_RECONCILIATION_ATTEMPT" || msg === "TENANT_MEMBERSHIP_MISMATCH") {
        return res.status(403).json({ error: msg });
      }
      if (msg === "USER_PROFILE_NOT_FOUND" || msg === "MEMBERSHIP_RECORD_NOT_FOUND") {
        return res.status(404).json({ error: msg });
      }
      if (msg === "NO_VALID_TENANT_MEMBERSHIP") {
        return res.status(400).json({ error: msg });
      }
      if (isAdminServiceUnavailableError(error)) {
        return res.status(503).json({
          error: "ADMIN_SERVICE_UNAVAILABLE",
          message: "Service de réconciliation temporairement indisponible."
        });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Claims reconciliation failed." });
    }
  });

  // API endpoint: Reject Colleague Invitation
  app.post("/api/invitations/reject", authenticateIdentityOnly, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const { inviteId, userId } = req.body || {};
      if (!inviteId || typeof inviteId !== "string" || !inviteId.trim()) {
        return res.status(400).json({ error: "MISSING_INVITE_ID", message: "Missing inviteId." });
      }

      if (userId && userId !== req.user.uid) {
        return res.status(403).json({
          error: "IDENTITY_SPOOFING_DETECTED",
          message: "userId must match the authenticated user."
        });
      }

      await InvitationService.rejectInvitation(inviteId.trim(), {
        uid: req.user.uid,
        email: req.user.email,
        emailVerified: req.user.emailVerified,
        role: req.user.role,
        business_id: req.user.business_id,
        isSuperAdmin: req.user.isSuperAdmin
      });
      res.json({ success: true });
    } catch (error: any) {
      const msg = String(error?.message || "");
      console.error("[Invitation API] Reject Error:", msg || "unknown");
      if (msg === "UNAUTHORIZED_INVITATION_ACTION" || msg === "EMAIL_VERIFICATION_REQUIRED") {
        return res.status(403).json({ error: msg });
      }
      if (msg === "INVITATION_NOT_FOUND") {
        return res.status(404).json({ error: msg });
      }
      if (msg === "INVITATION_NOT_PENDING") {
        return res.status(409).json({ error: msg });
      }
      if (isAdminServiceUnavailableError(error)) {
        return res.status(503).json({
          error: "ADMIN_SERVICE_UNAVAILABLE",
          message: "Service d'invitation temporairement indisponible."
        });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Failed to reject invitation." });
    }
  });

  // Server-authoritative User / Employee Email Change & Invitation Synchronization
  const handleAdminEmailChange = async (
    req: AuthenticatedRequest,
    res: express.Response,
    routeEmployeeId?: string
  ) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const body = req.body || {};
      const targetUid =
        typeof body.targetUid === "string"
          ? body.targetUid.trim()
          : typeof body.uid === "string"
            ? body.uid.trim()
            : undefined;
      const employeeId =
        (routeEmployeeId && routeEmployeeId.trim()) ||
        (typeof body.employeeId === "string" ? body.employeeId.trim() : undefined);
      const newEmail = typeof body.newEmail === "string" ? body.newEmail : body.email;
      const bodyBizId =
        typeof body.businessId === "string"
          ? body.businessId.trim()
          : typeof body.business_id === "string"
            ? body.business_id.trim()
            : undefined;
      const issueNewInvitationIfNonePending = Boolean(body.issueNewInvitationIfNonePending);

      const resolvedBusinessId = req.user.isSuperAdmin
        ? bodyBizId || req.user.business_id
        : resolveServerRouteTenant(req, res, bodyBizId);
      if (!req.user.isSuperAdmin && !resolvedBusinessId) return;

      const result = await UserEmailSyncAdminService.changeUserEmail({
        targetUid,
        employeeId,
        businessId: resolvedBusinessId || undefined,
        newEmail: String(newEmail || ""),
        issueNewInvitationIfNonePending,
        actor: {
          uid: req.user.uid,
          email: req.user.email,
          name: req.user.email || req.user.uid,
          role: req.user.role || "",
          business_id: req.user.business_id,
          isSuperAdmin: req.user.isSuperAdmin
        }
      });

      return res.json(result);
    } catch (error: any) {
      if (error instanceof UserEmailSyncError) {
        return res.status(error.statusCode).json({
          success: false,
          error: error.code,
          code: error.code,
          message: error.message,
          ...(error.details || {})
        });
      }
      const msg = String(error?.message || "");
      console.error("[UserEmailSync API] Error:", msg || "unknown");
      if (isAdminServiceUnavailableError(error)) {
        return res.status(503).json({
          success: false,
          error: "ADMIN_SERVICE_UNAVAILABLE",
          message: "Service de synchronisation d'identité temporairement indisponible.",
          requiresRetry: true
        });
      }
      return res.status(500).json({
        success: false,
        error: "INTERNAL_SERVER_ERROR",
        message: "Échec de la mise à jour et synchronisation de l'adresse email.",
        requiresRetry: true
      });
    }
  };

  app.post("/api/users/change-email", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireRecentReauth(300), (req: AuthenticatedRequest, res) =>
    handleAdminEmailChange(req, res)
  );

  app.post(
    "/api/employees/:employeeId/change-email",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    requireRecentReauth(300),
    (req: AuthenticatedRequest, res) => handleAdminEmailChange(req, res, req.params.employeeId)
  );

  // API endpoints: Centralized Identity, Role, Operational Profile & Versioned Invitation Lifecycle
  const handleAdminIdentityRoleChange = async (
    req: AuthenticatedRequest,
    res: any,
    employeeIdFromParam?: string
  ) => {
    try {
      const body = req.body || {};
      const actor = req.user!;
      const adminDb = getAdminFirestore();
      const adminAuth = getAdminAuth();
      const { IdentityLifecycleAdminService } = await import(
        "./src/services/identity/IdentityLifecycleAdminService"
      );

      const hasOperationalProfileInput =
        Object.prototype.hasOwnProperty.call(body, "newOperationalProfile") ||
        Object.prototype.hasOwnProperty.call(body, "operational_profile") ||
        Object.prototype.hasOwnProperty.call(body, "operationalProfile");

      const rawOperationalProfile = Object.prototype.hasOwnProperty.call(body, "newOperationalProfile")
        ? body.newOperationalProfile
        : Object.prototype.hasOwnProperty.call(body, "operational_profile")
          ? body.operational_profile
          : body.operationalProfile;

      const result = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb,
        adminAuth,
        actor: {
          uid: actor.uid,
          email: actor.email,
          role: actor.role,
          businessId: actor.business_id,
          isSuperAdmin: actor.isSuperAdmin
        },
        targetUid: typeof body.targetUid === "string" ? body.targetUid : undefined,
        employeeId:
          employeeIdFromParam ||
          (typeof body.employeeId === "string" ? body.employeeId : undefined),
        businessId:
          typeof body.businessId === "string"
            ? body.businessId
            : typeof body.business_id === "string"
              ? body.business_id
              : undefined,
        newEmail:
          typeof body.newEmail === "string"
            ? body.newEmail
            : typeof body.email === "string"
              ? body.email
              : undefined,
        newRole:
          typeof body.newRole === "string"
            ? body.newRole
            : typeof body.role === "string"
              ? body.role
              : undefined,
        newOperationalProfile: rawOperationalProfile,
        hasOperationalProfileInput,
        newBranchId:
          typeof body.newBranchId === "string"
            ? body.newBranchId
            : typeof body.branchId === "string"
              ? body.branchId
              : typeof body.branch_id === "string"
                ? body.branch_id
                : undefined,
        newDepartmentId:
          typeof body.newDepartmentId === "string"
            ? body.newDepartmentId
            : typeof body.departmentId === "string"
              ? body.departmentId
              : typeof body.department_id === "string"
                ? body.department_id
                : undefined,
        displayName:
          typeof body.displayName === "string"
            ? body.displayName
            : typeof body.name === "string"
              ? body.name
              : undefined,
        position: typeof body.position === "string" ? body.position : undefined,
        operationId: typeof body.operationId === "string" ? body.operationId : undefined,
        skipEmailDelivery: Boolean(body.skipEmailDelivery)
      });

      return res.status(result.statusCode || (result.success ? 200 : 500)).json(result);
    } catch (error: any) {
      const msg = String(error?.message || "");
      console.error("[IdentityLifecycle API] Error:", msg || "unknown");
      if (isAdminServiceUnavailableError(error)) {
        return res.status(503).json({
          success: false,
          error: "ADMIN_SERVICE_UNAVAILABLE",
          message: "Service de cycle de vie d'identité temporairement indisponible.",
          requiresRetry: true
        });
      }
      return res.status(500).json({
        success: false,
        error: "INTERNAL_SERVER_ERROR",
        message: "Échec de la synchronisation d'identité et de rôle.",
        requiresRetry: true
      });
    }
  };

  app.post(
    "/api/users/change-identity-role",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    requireRecentReauth(300),
    (req: AuthenticatedRequest, res) => handleAdminIdentityRoleChange(req, res)
  );

  app.post(
    "/api/employees/:employeeId/change-identity-role",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    requireRecentReauth(300),
    (req: AuthenticatedRequest, res) =>
      handleAdminIdentityRoleChange(req, res, req.params.employeeId)
  );

  app.post(
    "/api/users/reconcile-identity",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    async (req: AuthenticatedRequest, res) => {
      try {
        const body = req.body || {};
        const actor = req.user!;
        const adminDb = getAdminFirestore();
        const adminAuth = getAdminAuth();
        const { IdentityLifecycleAdminService } = await import(
          "./src/services/identity/IdentityLifecycleAdminService"
        );

        const result = await IdentityLifecycleAdminService.reconcileUserIdentity({
          adminDb,
          adminAuth,
          actor: {
            uid: actor.uid,
            email: actor.email,
            role: actor.role,
            businessId: actor.business_id,
            isSuperAdmin: actor.isSuperAdmin
          },
          targetUid: typeof body.targetUid === "string" ? body.targetUid : undefined,
          employeeId: typeof body.employeeId === "string" ? body.employeeId : undefined,
          businessId:
            typeof body.businessId === "string"
              ? body.businessId
              : typeof body.business_id === "string"
                ? body.business_id
                : undefined
        });

        return res.status(result.statusCode || (result.success ? 200 : 500)).json(result);
      } catch (error: any) {
        const msg = String(error?.message || "");
        console.error("[IdentityReconcile API] Error:", msg || "unknown");
        if (isAdminServiceUnavailableError(error)) {
          return res.status(503).json({
            success: false,
            error: "ADMIN_SERVICE_UNAVAILABLE",
            message: "Service de réconciliation temporairement indisponible.",
            requiresRetry: true
          });
        }
        return res.status(500).json({
          success: false,
          error: "INTERNAL_SERVER_ERROR",
          message: "Échec de la réconciliation d'identité.",
          requiresRetry: true
        });
      }
    }
  );

  // API endpoint: Get Subscription Plans (Admin SDK with read-only defaults fallback; supports ?publishedOnly=true)
  app.get("/api/subscriptions/plans", async (req, res) => {
    try {
      const { DEFAULT_SUBSCRIPTION_PLANS } = await import("./src/constants/subscriptionPlans");
      const publishedOnly =
        String(req.query?.publishedOnly || "").toLowerCase() === "true";
      let plans = [...DEFAULT_SUBSCRIPTION_PLANS].sort((a, b) => a.priceUsd - b.priceUsd);

      try {
        const adminDb = getAdminFirestore();
        const snap = await adminDb.collection("subscription_plans").get();
        if (!snap.empty) {
          plans = snap.docs
            .map((d) => {
              const data = d.data() as any;
              const priceUsd = data.priceUsd ?? data.price ?? 0;
              const priceHtg = data.priceHtg ?? Math.round(priceUsd * 131);
              const userLimit = data.quotas?.maxEmployees ?? data.userLimit ?? 10;
              const maxBranches = data.quotas?.maxBranches ?? data.maxBranches ?? 1;
              const maxTransactions =
                data.quotas?.maxMonthlyTransactions ?? data.maxTransactions ?? 1000;
              const maxStorageMB =
                data.quotas?.storageMb ?? data.maxStorageMB ?? 1000;
              const status = data.status || "ACTIVE";
              return {
                ...data,
                id: d.id,
                code: data.code || d.id,
                priceUsd,
                priceHtg,
                userLimit,
                maxBranches,
                maxTransactions,
                maxStorageMB,
                quotas: {
                  maxEmployees: userLimit,
                  maxBranches,
                  maxMonthlyTransactions: maxTransactions,
                  storageMb: maxStorageMB,
                },
                featuresEnabled: normalizeSaasModuleList(data.featuresEnabled || []),
                status,
                isPublished: data.isPublished ?? status === "ACTIVE",
                changePolicy: data.changePolicy || "IMMEDIATE",
                version: Number(data.version || 1),
                supportedGateways: data.supportedGateways ?? [
                  "stripe",
                  "moncash",
                  "natcash",
                  "bank_transfer"
                ]
              };
            })
            .sort((a, b) => a.priceUsd - b.priceUsd);
        }
      } catch (_adminReadErr) {
        // Local preview without service-account IAM cleanly falls back to DEFAULT_SUBSCRIPTION_PLANS
      }

      if (publishedOnly) {
        plans = plans.filter(
          (p) => p.status === "ACTIVE" && p.isPublished !== false
        );
      }

      res.json({ success: true, plans });
    } catch (error: any) {
      console.error("[Subscription Plans API] Error:", error);
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Failed to fetch plans." });
    }
  });

  // Gate 22: Resolve live EffectiveTenantEntitlements for authenticated tenant (or target tenant for SUPER_ADMIN)
  app.get("/api/subscriptions/entitlements", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
      const requestedBizId =
        typeof req.query?.businessId === "string" ? req.query.businessId.trim() : undefined;
      const businessId = resolveServerRouteTenant(req, res, requestedBizId);
      if (!businessId) return;

      const forceRefresh =
        String(req.query?.forceRefresh || "").toLowerCase() === "true";
      const entitlements = await resolveTenantEntitlementsServer(
        getAdminFirestore(),
        businessId,
        { bypassCache: forceRefresh }
      );
      return res.status(200).json({ success: true, entitlements });
    } catch (error: any) {
      console.error("[Subscription Entitlements API] Error:", error);
      return res.status(500).json({
        success: false,
        error: "INTERNAL_SERVER_ERROR",
        message: "Impossible de résoudre les droits d'abonnement."
      });
    }
  });

  // Gate 22: SuperAdmin Commercial Plan Governance Endpoints
  app.put(
    "/api/superadmin/plans/:planId",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    requireSuperAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const planPayload = {
          ...(req.body || {}),
          id: req.params.planId || req.body?.id
        };
        const result = await savePlanCommercialServer(
          getAdminFirestore(),
          {
            uid: req.user!.uid,
            email: req.user!.email || "",
            name: (req.user as any).name || req.user!.email || "Super Admin",
            role: String(req.user!.role || "SUPER_ADMIN"),
            isSuperAdmin: true
          },
          planPayload
        );
        return res.status(result.httpStatus).json(result.body);
      } catch (error: any) {
        console.error("[SuperAdmin Plan Save API] Error:", error);
        return res.status(500).json({
          success: false,
          error: "INTERNAL_SERVER_ERROR",
          message: "Échec de la sauvegarde du forfait commercial."
        });
      }
    }
  );

  app.post(
    "/api/superadmin/plans/:planId/archive",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    requireSuperAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const result = await archivePlanCommercialServer(
          getAdminFirestore(),
          {
            uid: req.user!.uid,
            email: req.user!.email || "",
            name: (req.user as any).name || req.user!.email || "Super Admin",
            role: String(req.user!.role || "SUPER_ADMIN"),
            isSuperAdmin: true
          },
          req.params.planId
        );
        return res.status(result.httpStatus).json(result.body);
      } catch (error: any) {
        console.error("[SuperAdmin Plan Archive API] Error:", error);
        return res.status(500).json({
          success: false,
          error: "INTERNAL_SERVER_ERROR",
          message: "Échec de l'archivage du forfait."
        });
      }
    }
  );

  app.get(
    "/api/superadmin/plans/audit-logs",
    authenticateToken,
    requireSuperAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const limitNum = Math.min(200, Math.max(1, Number(req.query?.limit) || 50));
        const adminDb = getAdminFirestore();
        const snap = await adminDb.collection("plan_audit_logs").get();
        const logs = snap.docs
          .map((d) => ({ id: d.id, ...(d.data() as any) }))
          .sort((a, b) =>
            String(b.timestamp || "").localeCompare(String(a.timestamp || ""))
          )
          .slice(0, limitNum);
        return res.status(200).json({ success: true, logs });
      } catch (error: any) {
        console.error("[SuperAdmin Plan Audit Logs API] Error:", error);
        return res.status(500).json({
          success: false,
          error: "INTERNAL_SERVER_ERROR",
          message: "Impossible de charger l'historique commercial."
        });
      }
    }
  );

  app.get(
    "/api/superadmin/tenants/:businessId/overrides",
    authenticateToken,
    requireSuperAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const businessId = String(req.params.businessId || "").trim();
        if (!businessId || isInvalidTenantId(businessId)) {
          return res.status(400).json({
            success: false,
            error: "INVALID_TENANT_ID",
            message: "Identifiant d'entreprise invalide."
          });
        }
        const adminDb = getAdminFirestore();
        const [modernSnap, entitlements] = await Promise.all([
          adminDb
            .collection("businesses")
            .doc(businessId)
            .collection("settings")
            .doc("features")
            .get(),
          resolveTenantEntitlementsServer(adminDb, businessId, {
            bypassCache: true
          })
        ]);
        const overrides = modernSnap.exists
          ? (modernSnap.data() as any)?.commercialOverrides || null
          : null;
        return res.status(200).json({
          success: true,
          businessId,
          overrides,
          entitlements
        });
      } catch (error: any) {
        console.error("[SuperAdmin Tenant Overrides Read API] Error:", error);
        return res.status(500).json({
          success: false,
          error: "INTERNAL_SERVER_ERROR",
          message: "Impossible de charger les surcharges commerciales du tenant."
        });
      }
    }
  );

  app.put(
    "/api/superadmin/tenants/:businessId/overrides",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    requireSuperAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const businessId = String(req.params.businessId || "").trim();
        const result = await updateTenantOverridesServer(
          getAdminFirestore(),
          {
            uid: req.user!.uid,
            email: req.user!.email || "",
            name: (req.user as any).name || req.user!.email || "Super Admin",
            role: String(req.user!.role || "SUPER_ADMIN"),
            isSuperAdmin: true
          },
          businessId,
          req.body || {}
        );
        return res.status(result.httpStatus).json(result.body);
      } catch (error: any) {
        console.error("[SuperAdmin Tenant Overrides Update API] Error:", error);
        return res.status(500).json({
          success: false,
          error: "INTERNAL_SERVER_ERROR",
          message: "Échec de la mise à jour des surcharges commerciales."
        });
      }
    }
  );

  // API endpoint: Select / Assign Subscription Plan (Authoritative Admin SDK SSOT for OWNER & SUPER_ADMIN)
  app.post("/api/subscriptions/select-plan", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const { selectSubscriptionPlanServer } = await import("./src/services/billing/SubscriptionServerService");
      const adminDb = getAdminFirestore();
      const user = req.user;
      if (!user?.uid) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHENTICATED",
          message: "Authentification requise.",
        });
      }

      const idempotencyKey =
        (req.headers["idempotency-key"] as string | undefined) ||
        req.body?.idempotencyKey;

      const result = await selectSubscriptionPlanServer(
        adminDb,
        {
          uid: user.uid,
          email: user.email || "",
          name: (user as any).name || user.email || "Utilisateur",
          role: String(user.role || "EMPLOYEE"),
          businessId: user.business_id || (user as any).businessId || null,
        },
        {
          planId: req.body?.planId,
          businessId: req.body?.businessId,
          idempotencyKey,
          customUserLimit: req.body?.customUserLimit,
          replacePending: req.body?.replacePending === true,
          paymentConfirmed: req.body?.paymentConfirmed === true,
          paymentReference: req.body?.paymentReference,
        }
      );

      return res.status(result.httpStatus).json(result.body);
    } catch (error: any) {
      console.error("[Subscription Select Plan API] Error:", error);
      return res.status(500).json({
        success: false,
        error: "INTERNAL_SERVER_ERROR",
        message: "Erreur serveur lors du traitement de la demande d'abonnement.",
      });
    }
  });

  // API endpoints: Employee Overpayment Receivables & Recovery Workflow (POST-ENG-05)
  app.get("/api/payroll/receivables", authenticateToken, requireModuleEntitlement("payroll"), async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.query.businessId as string);
      if (!businessId) return;

      const userRole = (req.user!.role || "").toUpperCase();
      if (!req.user!.isSuperAdmin && !RECEIVABLE_READ_ROLES.has(userRole)) {
        return res.status(403).json({
          error: "FORBIDDEN_ROLE",
          message: "Your role is not authorized to view employee receivables."
        });
      }

      const { listReceivablesByBusinessWithAdmin } = await import(
        "./src/services/payroll/EmployeeReceivableAdminService"
      );
      const adminFirestore = getAdminFirestore();
      const receivables = await listReceivablesByBusinessWithAdmin(businessId, adminFirestore);
      res.json({ success: true, receivables });
    } catch (error: any) {
      console.error("[Receivables API] Fetch error:", error);
      if (error?.code === "TENANT_ISOLATION_VIOLATION") {
        return res.status(403).json({
          error: "TENANT_ISOLATION_VIOLATION",
          message: "Tenant isolation violation detected on employee receivable record."
        });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Failed to fetch receivables." });
    }
  });

  app.post("/api/payroll/receivables/approve", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("payroll"), async (req: AuthenticatedRequest, res) => {
    try {
      const { receivableId, businessId: bodyBizId, approver, approvalReason } = req.body || {};
      const businessId = resolveServerRouteTenant(req, res, bodyBizId);
      if (!businessId) return;

      const { EmployeeReceivableAdminService } = await import("./src/domains/payroll/services/EmployeeReceivableAdminService");
      const result = await EmployeeReceivableAdminService.approveProposalWithAdmin({
        adminDb: getAdminFirestore(),
        actor: {
          uid: req.user!.uid,
          email: req.user!.email,
          role: req.user!.role || "",
          isSuperAdmin: Boolean(req.user!.isSuperAdmin),
          business_id: req.user!.business_id,
        },
        businessId,
        receivableId,
        idempotencyKey: resolveIdempotencyKey(req),
        approverClaimedId: approver?.id,
        approvalReason,
      });

      res.json({ success: true, ...result });
    } catch (error: any) {
      console.error("[Receivables API] Approval error:", error);
      const code = error?.code || "";
      if (code === "IDEMPOTENCY_KEY_CONFLICT") {
        return res.status(409).json({ error: code, message: error?.message || "Idempotency key conflict." });
      }
      if (
        code === "TENANT_ISOLATION_VIOLATION" ||
        code === "SEGREGATION_OF_DUTIES_VIOLATION" ||
        code === "UNAUTHORIZED_APPROVER" ||
        code === "FORBIDDEN_ROLE" ||
        code === "IDENTITY_SPOOFING_DETECTED"
      ) {
        return res.status(403).json({ error: code, message: "Approval forbidden by security policy." });
      }
      if (code === "RECEIVABLE_NOT_FOUND") {
        return res.status(404).json({ error: code, message: "Receivable proposal not found." });
      }
      if (
        code === "MISSING_IDEMPOTENCY_KEY" ||
        code === "MISSING_RECEIVABLE_ID" ||
        code === "INVALID_STATUS_TRANSITION" ||
        code === "INVALID_ACCOUNT_MAPPING"
      ) {
        return res.status(400).json({ error: code, message: error?.message || "Invalid receivable approval request." });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Failed to approve receivable proposal." });
    }
  });

  app.post("/api/payroll/receivables/repayment", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("payroll"), async (req: AuthenticatedRequest, res) => {
    try {
      const { receivableId, businessId: bodyBizId, amount, amountCents, paymentMethod, method, recordedBy, notes } = req.body || {};
      const numericAmount =
        amount !== undefined
          ? Number(amount)
          : amountCents !== undefined
            ? Number(amountCents) / 100
            : NaN;

      const businessId = resolveServerRouteTenant(req, res, bodyBizId);
      if (!businessId) return;

      const { EmployeeReceivableAdminService } = await import("./src/domains/payroll/services/EmployeeReceivableAdminService");
      const result = await EmployeeReceivableAdminService.recordRepaymentWithAdmin({
        adminDb: getAdminFirestore(),
        actor: {
          uid: req.user!.uid,
          email: req.user!.email,
          role: req.user!.role || "",
          isSuperAdmin: Boolean(req.user!.isSuperAdmin),
          business_id: req.user!.business_id,
        },
        businessId,
        receivableId,
        amount: numericAmount,
        paymentMethod: paymentMethod || method || "BANK",
        notes,
        recordedByClaimedId: recordedBy?.id,
        idempotencyKey: resolveIdempotencyKey(req),
      });

      res.json({ success: true, ...result });
    } catch (error: any) {
      console.error("[Receivables API] Repayment error:", error);
      const code = error?.code || "";
      if (code === "IDEMPOTENCY_KEY_CONFLICT") {
        return res.status(409).json({ error: code, message: error?.message || "Idempotency key conflict." });
      }
      if (
        code === "TENANT_ISOLATION_VIOLATION" ||
        code === "FORBIDDEN_ROLE" ||
        code === "IDENTITY_SPOOFING_DETECTED"
      ) {
        return res.status(403).json({ error: code, message: "Repayment forbidden by security policy." });
      }
      if (code === "RECEIVABLE_NOT_FOUND") {
        return res.status(404).json({ error: code, message: "Receivable not found." });
      }
      if (
        code === "MISSING_IDEMPOTENCY_KEY" ||
        code === "MISSING_REPAYMENT_PARAMS" ||
        code === "RECEIVABLE_NOT_ACTIVE" ||
        code === "INVALID_REPAYMENT_AMOUNT" ||
        code === "OVERPAYMENT_REJECTED" ||
        code === "INVALID_STATUS_TRANSITION"
      ) {
        return res.status(400).json({ error: code, message: error?.message || "Invalid repayment parameters or state." });
      }
      res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: "Failed to record repayment." });
    }
  });

  const mapLedgerErrorToStatus = (code: string): number => {
    if (code === "UNAUTHENTICATED") return 401;
    if (
      code === "USER_INACTIVE" ||
      code === "FORBIDDEN_ROLE" ||
      code === "FORBIDDEN_TENANT_ACCESS" ||
      code === "FORBIDDEN_BRANCH_ACCESS" ||
      code === "MISSING_BRANCH_SCOPE" ||
      code === "PRIVILEGE_ESCALATION_DETECTED" ||
      code === "TENANT_ISOLATION_VIOLATION" ||
      code === "MAKER_CHECKER_VIOLATION" ||
      code === "REVERSAL_TENANT_MISMATCH" ||
      code === "OFFICIAL_LEDGER_DELETE_FORBIDDEN"
    ) {
      return 403;
    }
    if (
      code === "LEDGER_TX_NOT_FOUND" ||
      code === "RECONCILIATION_NOT_FOUND" ||
      code === "REFERENCED_LEDGER_TX_NOT_FOUND" ||
      code === "REFERENCED_SETTLEMENT_NOT_FOUND"
    ) {
      return 404;
    }
    if (
      code === "DUPLICATE_BUSINESS_REFERENCE" ||
      code === "IDEMPOTENCY_ACTOR_MISMATCH" ||
      code === "IDEMPOTENCY_OPERATION_MISMATCH" ||
      code === "LEDGER_ENTRY_IMMUTABLE" ||
      code === "IDEMPOTENCY_PAYLOAD_MISMATCH" ||
      code === "IDEMPOTENCY_CONCURRENT_IN_PROGRESS" ||
      code === "INVALID_REVERSAL_STATUS" ||
      code === "DOUBLE_REVERSAL_FORBIDDEN" ||
      code === "RECONCILIATION_LOCKED" ||
      code === "DUPLICATE_RECONCILIATION" ||
      code === "DUPLICATE_MATCH_REFERENCE" ||
      code === "ACCOUNTING_PERIOD_CLOSED"
    ) {
      return 409;
    }
    if (
      code === "FORENSIC_SECRET_MISSING" ||
      code === "FORENSIC_SECRET_TOO_SHORT" ||
      code === "FORENSIC_CRYPTO_UNAVAILABLE" ||
      code === "FORENSIC_SIGNING_FAILED" ||
      code === "BADGE_HMAC_SECRET_MISSING" ||
      code === "BADGE_HMAC_SECRET_INVALID"
    ) {
      return 503;
    }
    return 400;
  };

  const mapWorkspaceErrorToStatus = (code: string): number => {
    if (
      code === "EMPLOYEE_IMPERSONATION_FORBIDDEN" ||
      code === "WORKSPACE_SALES_DISABLED" ||
      code === "WORKSPACE_SERVICES_DISABLED" ||
      code === "WORKSPACE_EXPENSE_CLAIMS_DISABLED" ||
      code === "AUDITOR_READ_ONLY" ||
      code === "FORBIDDEN_EXPENSE_CLAIM_ROLE" ||
      code === "FORBIDDEN_CLAIM_OWNER" ||
      code === "FORBIDDEN_VENDEUR_SERVICES_ACCESS" ||
      code === "FORBIDDEN_TELLER_COMMERCIAL_ACCESS" ||
      code === "FORBIDDEN_EMPLOYEE_CASH_ACCESS" ||
      code === "OVERSIGHT_ROLE_OPERATIONAL_DENY" ||
      code === "MISSING_OPERATIONAL_PROFILE" ||
      code === "INVALID_OPERATIONAL_PROFILE" ||
      code === "RETIRED_OPERATIONAL_PROFILE" ||
      code === "FORBIDDEN_BARBER_ALIAS" ||
      code === "FORBIDDEN_ROLE_PROFILE_COMBINATION" ||
      code === "UNAUTHENTICATED_OR_MISSING_ROLE"
    ) {
      return 403;
    }
    if (code === "EXPENSE_CLAIM_NOT_FOUND") {
      return 404;
    }
    if (
      code === "PAYROLL_PERIOD_CLOSED" ||
      code === "CLOSED_PAYROLL_HISTORY_IMMUTABLE" ||
      code === "EXPENSE_CLAIM_ALREADY_POSTED" ||
      code === "INVALID_EXPENSE_CLAIM_TRANSITION"
    ) {
      return 409;
    }
    return mapLedgerErrorToStatus(code);
  };

  const resolveIdempotencyKey = (req: AuthenticatedRequest): string => {
    const headerKey = req.headers["x-idempotency-key"];
    if (typeof headerKey === "string" && headerKey.trim()) return headerKey.trim();
    if (typeof req.body?.idempotencyKey === "string" && req.body.idempotencyKey.trim()) {
      return req.body.idempotencyKey.trim();
    }
    return "";
  };

  // P0-2.1: Backend-owned General Ledger Entry Creation
  app.post("/api/ledger/entries", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await LedgerAdminService.createLedgerEntry({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "LEDGER_ENTRY_FAILED";
      const status = mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to record ledger entry."
      });
    }
  });

  // P0-2.1: Backend-owned General Ledger Bulk Import
  app.post("/api/ledger/bulk-import", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await LedgerAdminService.bulkImportLedgerEntries({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.failedCount > 0 ? 207 : 200).json({
        success: result.failedCount === 0,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "LEDGER_BULK_IMPORT_FAILED";
      const status = mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to bulk import ledger entries."
      });
    }
  });

  // P0-2.2: Backend-owned Draft Ledger Batch Delete (official POSTED/LOCKED/REVERSED entries forbidden)
  app.post("/api/ledger/entries/batch-delete", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireRecentReauth(300), requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await LedgerAdminService.deleteDraftTransactions({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "LEDGER_BATCH_DELETE_FAILED";
      const status = mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to delete draft ledger entries."
      });
    }
  });

  // P0-2.1: Backend-owned Atomic Ledger Reversal
  app.post("/api/ledger/entries/:txId/reverse", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await LedgerAdminService.reverseLedgerEntry({
        adminDb: getAdminFirestore(),
        actor: req.user,
        txId: req.params.txId,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "LEDGER_REVERSAL_FAILED";
      const status = mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to reverse ledger entry."
      });
    }
  });

  // P0-2.9: Backend-owned Structural Attribution Repair (non-posted entries only)
  app.post("/api/ledger/entries/:txId/repair-attribution", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await LedgerAdminService.repairAttribution({
        adminDb: getAdminFirestore(),
        actor: req.user,
        txId: req.params.txId,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "LEDGER_REPAIR_FAILED";
      const status = mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to repair ledger entry attribution."
      });
    }
  });

  // LOT B: General Ledger Periodic Close & Reopen (Server-authoritative)
  app.get("/api/accounting/periods", authenticateToken, requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.query.businessId as string);
      if (!businessId) return;
      const periods = await AccountingPeriodService.listPeriods(getAdminFirestore(), businessId);
      return res.status(200).json({ success: true, periods });
    } catch (err: any) {
      const status = err?.code === "MISSING_TENANT_CONTEXT" ? 400 : 500;
      return res.status(status).json({ success: false, error: err?.code || "PERIODS_LIST_FAILED", message: err?.message });
    }
  });

  app.post("/api/accounting/periods/:periodKey/close", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.body?.businessId ?? req.body?.business_id);
      if (!businessId) return;
      const record = await AccountingPeriodService.closePeriod({
        adminDb: getAdminFirestore(),
        businessId,
        periodKey: req.params.periodKey,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email,
        actorRole: req.user!.role,
        isSuperAdmin: req.user!.isSuperAdmin,
      });
      return res.status(200).json({ success: true, period: record });
    } catch (err: any) {
      const code = err?.code || "PERIOD_CLOSE_FAILED";
      const status =
        code === "FORBIDDEN_ROLE" ? 403 :
        code === "INVALID_PERIOD_KEY" || code === "MISSING_TENANT_CONTEXT" ? 400 :
        code === "PERIOD_ALREADY_CLOSED" || code === "PERIOD_CLOSE_BLOCKED_PENDING_ENTRIES" || code === "PERIOD_CLOSE_UNBALANCED" ? 409 :
        500;
      return res.status(status).json({ success: false, error: code, code, message: err?.message || "Failed to close accounting period." });
    }
  });

  app.post("/api/accounting/periods/:periodKey/reopen", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.body?.businessId ?? req.body?.business_id);
      if (!businessId) return;
      const record = await AccountingPeriodService.reopenPeriod({
        adminDb: getAdminFirestore(),
        businessId,
        periodKey: req.params.periodKey,
        reason: req.body?.reason,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email,
        actorRole: req.user!.role,
        isSuperAdmin: req.user!.isSuperAdmin,
      });
      return res.status(200).json({ success: true, period: record });
    } catch (err: any) {
      const code = err?.code || "PERIOD_REOPEN_FAILED";
      const status =
        code === "FORBIDDEN_ROLE" ? 403 :
        code === "INVALID_PERIOD_KEY" || code === "MISSING_TENANT_CONTEXT" || code === "REOPEN_REASON_REQUIRED" ? 400 :
        code === "PERIOD_NOT_CLOSED" ? 409 :
        500;
      return res.status(status).json({ success: false, error: code, code, message: err?.message || "Failed to reopen accounting period." });
    }
  });

  // LOT C: Documentary & Administrative KYC Workflow (Owner submit/view, Super Admin review)
  app.get("/api/kyc/status", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.query.businessId as string);
      if (!businessId) return;
      const [kyc, storageCheck] = await Promise.all([
        KycService.getKycStatus({
          adminDb: getAdminFirestore(),
          businessId,
          actorRole: req.user!.role,
          isSuperAdmin: req.user!.isSuperAdmin,
        }),
        checkAdminStorageAvailability(),
      ]);
      return res.status(200).json({
        success: true,
        kyc,
        storageAvailable: storageCheck.available,
        ...(storageCheck.available
          ? {}
          : {
              storageMessage:
                "Le dépôt de documents KYC est temporairement indisponible. Les opérations administratives restent accessibles.",
            }),
      });
    } catch (err: any) {
      const code = err?.code || "KYC_STATUS_FAILED";
      const status = code === "FORBIDDEN_ROLE" ? 403 : code === "MISSING_TENANT_CONTEXT" ? 400 : 500;
      return res.status(status).json({ success: false, error: code, code, message: err?.message });
    }
  });

  app.post("/api/kyc/submit", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.body?.businessId ?? req.body?.business_id);
      if (!businessId) return;
      const hasAdminInfo = req.body?.administrativeInfo && typeof req.body.administrativeInfo === "object";
      const hasDocs = Array.isArray(req.body?.documents) && req.body.documents.length > 0;
      const kyc =
        hasAdminInfo && !hasDocs
          ? await KycService.submitAdministrativeKyc({
              adminDb: getAdminFirestore(),
              businessId,
              actorUid: req.user!.uid,
              actorEmail: req.user!.email,
              actorRole: req.user!.role,
              isSuperAdmin: req.user!.isSuperAdmin,
              administrativeInfo: req.body.administrativeInfo,
            })
          : await KycService.submitKycDocuments({
              adminDb: getAdminFirestore(),
              businessId,
              actorUid: req.user!.uid,
              actorEmail: req.user!.email,
              actorRole: req.user!.role,
              isSuperAdmin: req.user!.isSuperAdmin,
              documents: req.body?.documents || [],
            });
      return res.status(200).json({ success: true, kyc });
    } catch (err: any) {
      const code = err?.code || "KYC_SUBMIT_FAILED";
      const status =
        code === "FORBIDDEN_ROLE" ? 403 :
        code.startsWith("INVALID_KYC_") || code === "KYC_DOCUMENTS_REQUIRED" || code === "MISSING_TENANT_CONTEXT" ? 400 :
        code === "KYC_ALREADY_APPROVED" ? 409 :
        500;
      return res.status(status).json({ success: false, error: code, code, message: err?.message });
    }
  });

  app.post("/api/kyc/:businessId/review", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireSuperAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const kyc = await KycService.reviewKycSubmission({
        adminDb: getAdminFirestore(),
        businessId: req.params.businessId,
        decision: req.body?.decision,
        rejectionReason: req.body?.rejectionReason,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email,
        isSuperAdmin: req.user!.isSuperAdmin,
      });
      return res.status(200).json({ success: true, kyc });
    } catch (err: any) {
      const code = err?.code || "KYC_REVIEW_FAILED";
      const status =
        code === "FORBIDDEN_SUPER_ADMIN_ONLY" ? 403 :
        code === "INVALID_KYC_DECISION" || code === "KYC_REJECTION_REASON_REQUIRED" || code === "MISSING_TENANT_CONTEXT" ? 400 :
        code === "KYC_NOT_FOUND" ? 404 :
        code === "INVALID_KYC_TRANSITION" ? 409 :
        500;
      return res.status(status).json({ success: false, error: code, code, message: err?.message });
    }
  });

  app.post("/api/kyc/upload", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.body?.businessId ?? req.body?.business_id);
      if (!businessId) return;
      const storageCheck = await checkAdminStorageAvailability();
      const result = await KycService.uploadKycBinaryDocument({
        adminDb: getAdminFirestore(),
        storageBucket: storageCheck.available ? getAdminStorageBucket() : null,
        storageAvailable: storageCheck.available,
        onStorageError: invalidateStorageAvailabilityCache,
        businessId,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email,
        actorRole: req.user!.role,
        isSuperAdmin: req.user!.isSuperAdmin,
        docType: req.body?.docType,
        fileName: req.body?.fileName,
        declaredMimeType: req.body?.mimeType,
        contentBase64: req.body?.contentBase64,
      });
      return res.status(201).json({ success: true, ...result });
    } catch (err: any) {
      const code = err?.code || "KYC_UPLOAD_FAILED";
      const status =
        code === "FORBIDDEN_ROLE" ? 403 :
        code.startsWith("INVALID_KYC_") || code === "KYC_MIME_SPOOF_DETECTED" || code === "MISSING_TENANT_CONTEXT" ? 400 :
        code === "KYC_ALREADY_APPROVED" ? 409 :
        code === "KYC_STORAGE_UNAVAILABLE" ? 503 :
        500;
      return res.status(status).json({ success: false, error: code, code, message: err?.message });
    }
  });

  app.get("/api/kyc/:businessId/documents/:docId/download", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.params.businessId);
      if (!businessId) return;
      const storageCheck = await checkAdminStorageAvailability();
      const { document, buffer } = await KycService.downloadKycBinaryDocument({
        adminDb: getAdminFirestore(),
        storageBucket: storageCheck.available ? getAdminStorageBucket() : null,
        storageAvailable: storageCheck.available,
        onStorageError: invalidateStorageAvailabilityCache,
        businessId,
        docId: req.params.docId,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email,
        actorRole: req.user!.role,
        isSuperAdmin: req.user!.isSuperAdmin,
      });
      res.setHeader("Content-Type", document.mimeType);
      res.setHeader("Content-Disposition", `attachment; filename="${document.fileName}"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(200).send(buffer);
    } catch (err: any) {
      const code = err?.code || "KYC_DOWNLOAD_FAILED";
      const status =
        code === "FORBIDDEN_ROLE" ? 403 :
        code === "KYC_DOCUMENT_NOT_FOUND" ? 404 :
        code === "KYC_STORAGE_UNAVAILABLE" ? 503 :
        500;
      return res.status(status).json({ success: false, error: code, code, message: err?.message });
    }
  });

  app.get("/api/kyc/:businessId/documents/:docId", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId = resolveServerRouteTenant(req, res, req.params.businessId);
      if (!businessId) return;
      const document = await KycService.getAuthorizedKycDocument({
        adminDb: getAdminFirestore(),
        businessId,
        docId: req.params.docId,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email,
        actorRole: req.user!.role,
        isSuperAdmin: req.user!.isSuperAdmin,
      });
      return res.status(200).json({ success: true, document });
    } catch (err: any) {
      const code = err?.code || "KYC_DOCUMENT_ACCESS_FAILED";
      const status = code === "FORBIDDEN_ROLE" ? 403 : code === "KYC_DOCUMENT_NOT_FOUND" ? 404 : 500;
      return res.status(status).json({ success: false, error: code, code, message: err?.message });
    }
  });

  // Backend-owned Persistent Bank Reconciliation (Draft Save + Reference Verification)
  app.post("/api/accounting/bank-reconciliations", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await BankReconciliationAdminService.saveReconciliation({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "BANK_RECONCILIATION_SAVE_FAILED";
      const status = mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to save bank reconciliation."
      });
    }
  });

  // Backend-owned Bank Reconciliation Finalization & Lock
  app.post("/api/accounting/bank-reconciliations/:reconciliationId/finalize", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("accounting"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await BankReconciliationAdminService.finalizeReconciliation({
        adminDb: getAdminFirestore(),
        actor: req.user,
        reconciliationId: req.params.reconciliationId,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "BANK_RECONCILIATION_FINALIZE_FAILED";
      const status = mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to finalize bank reconciliation."
      });
    }
  });

  // Sprint 10: Backend-owned Central Exchange Rate Pair Persistence
  app.post("/api/currency/rates", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await ExchangeRateAdminService.savePairRate({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "EXCHANGE_RATE_SAVE_FAILED";
      const status = code === "HISTORICAL_RATE_IMMUTABLE" ? 409 : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to save exchange rate."
      });
    }
  });

  // Sprint 10: Backend-owned Daily Exchange Rate Grid Persistence
  app.post("/api/currency/daily-grid", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await ExchangeRateAdminService.saveDailyRateGrid({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "EXCHANGE_RATE_GRID_SAVE_FAILED";
      const status = code === "HISTORICAL_RATE_IMMUTABLE" ? 409 : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to save daily exchange rate grid."
      });
    }
  });

  // Sprint 11: Backend-owned Financial Anomaly Alert Status Persistence & Audit
  app.post("/api/analytics/alerts/status", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("bi"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await FinancialAlertAdminService.updateAlertStatus({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "ALERT_STATUS_UPDATE_FAILED";
      const status = mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to update financial alert status."
      });
    }
  });

  // BADGE-05: Backend-owned Atomic Employee Badge Generation / Activation / Rotation / Lookup / Revocation
  app.post("/api/staff/badges/generate", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("attendance"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await BadgeAdminService.generateOrGetBadge({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.reused || result.replayed ? 200 : 201).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "BADGE_GENERATION_FAILED";
      const status =
        code === "TARGET_EMPLOYEE_NOT_FOUND"
          ? 404
          : code === "TARGET_EMPLOYEE_INACTIVE"
            ? 422
            : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to generate employee badge."
      });
    }
  });

  app.post("/api/staff/badges/:badgeId/activate", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("attendance"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await BadgeAdminService.activateBadge({
        adminDb: getAdminFirestore(),
        actor: req.user,
        badgeId: req.params.badgeId,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "BADGE_ACTIVATION_FAILED";
      const status =
        code === "BADGE_NOT_FOUND" || code === "TARGET_EMPLOYEE_NOT_FOUND"
          ? 404
          : code === "BADGE_REVOKED_IMMUTABLE" || code === "BADGE_EXPIRED"
            ? 409
            : code === "TARGET_EMPLOYEE_INACTIVE"
              ? 422
              : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to activate employee badge."
      });
    }
  });

  app.get("/api/staff/badges/employee/:employeeId", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
      const badgeStatus = await BadgeAdminService.getBadgeStatusByEmployee({
        adminDb: getAdminFirestore(),
        actor: req.user,
        employeeId: req.params.employeeId,
        businessId: typeof req.query?.businessId === "string" ? req.query.businessId : undefined
      });
      return res.status(200).json({
        success: true,
        badge: badgeStatus.badge,
        latestBadge: badgeStatus.latestBadge,
        effectiveStatus: badgeStatus.effectiveStatus
      });
    } catch (error: any) {
      const code = error?.code || "BADGE_LOOKUP_FAILED";
      const status = code === "TARGET_EMPLOYEE_NOT_FOUND" ? 404 : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to fetch active employee badge."
      });
    }
  });

  app.post("/api/staff/badges/verify", authenticateToken, requireKioskOrTrustedDevice, requireModuleEntitlement("attendance"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await BadgeAdminService.verifyBadgePayload({
        adminDb: getAdminFirestore(),
        actor: req.user,
        badgeId: String(req.body?.badgeId || req.body?.badge_id || ""),
        signature: String(req.body?.signature || ""),
        businessId: typeof req.body?.businessId === "string" ? req.body.businessId : undefined,
        qrPayload: typeof req.body?.qrPayload === "string" ? req.body.qrPayload : undefined
      });
      return res.status(result.valid ? 200 : 422).json({
        success: result.valid,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "BADGE_VERIFICATION_FAILED";
      const status = mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        valid: false,
        error: code,
        code,
        message: error?.message || "Failed to verify employee badge."
      });
    }
  });

  app.post("/api/staff/badges/:badgeId/revoke", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("attendance"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await BadgeAdminService.revokeBadge({
        adminDb: getAdminFirestore(),
        actor: req.user,
        badgeId: req.params.badgeId,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "BADGE_REVOKE_FAILED";
      const status = code === "BADGE_NOT_FOUND" ? 404 : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to revoke employee badge."
      });
    }
  });

  // LOT R2-A2: Backend-owned Atomic Payroll Cycle Creation with transactional period locks
  app.post("/api/payroll/cycles", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("payroll"), async (req: AuthenticatedRequest, res) => {
    try {
      const body = req.body || {};
      const businessId = resolveServerRouteTenant(req, res, body.businessId ?? body.business_id);
      if (!businessId) return;

      const { PayrollCycleAdminService } = await import("./src/domains/payroll/services/PayrollCycleAdminService");
      const result = await PayrollCycleAdminService.createCycleWithAdmin({
        adminDb: getAdminFirestore(),
        actor: req.user,
        businessId,
        idempotencyKey: resolveIdempotencyKey(req),
        body,
      });
      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        ...result,
      });
    } catch (error: any) {
      const code = error?.code || "PAYROLL_CYCLE_CREATE_FAILED";
      const status =
        code === "PAYROLL_PERIOD_OVERLAP" || code === "IDEMPOTENCY_KEY_CONFLICT" || code === "DUPLICATE_CYCLE_ID"
          ? 409
          : code === "FORBIDDEN_ROLE" || code === "FORBIDDEN_TENANT_ACCESS" || code === "ROLE_SPOOFING_DETECTED"
            ? 403
            : code === "INVALID_PAYROLL_PERIOD" || code === "INVALID_CURRENCY" || code === "PAYROLL_PERIOD_TOO_LONG" || code === "MISSING_BUSINESS_ID"
              ? 400
              : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to create payroll cycle.",
      });
    }
  });

  // LOT R3-D: Backend-owned Authoritative Immutable Payroll Snapshot Creation
  app.post("/api/payroll/cycles/:cycleId/snapshot", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("payroll"), async (req: AuthenticatedRequest, res) => {
    try {
      const body = req.body || {};
      const businessId = resolveServerRouteTenant(req, res, body.businessId ?? body.business_id);
      if (!businessId) return;

      const { PayrollSnapshotAdminService } = await import("./src/domains/payroll/services/PayrollSnapshotAdminService");
      const result = await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
        adminDb: getAdminFirestore(),
        actor: req.user,
        businessId,
        cycleId: req.params.cycleId,
      });
      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        ...result,
      });
    } catch (error: any) {
      const code = error?.code || "PAYROLL_SNAPSHOT_CREATE_FAILED";
      const status =
        code === "PAYROLL_CYCLE_NOT_FOUND"
          ? 404
          : code === "SNAPSHOT_CONFLICT"
            ? 409
            : code === "FORBIDDEN_ROLE" || code === "FORBIDDEN_TENANT_ACCESS"
              ? 403
              : code === "EMPTY_PAYROLL_RECORDS" ||
                  code === "INVALID_PAYROLL_PERIOD" ||
                  code === "INVALID_CURRENCY" ||
                  code === "INVALID_CYCLE_STATUS" ||
                  code === "INVALID_SNAPSHOT_NUMERIC" ||
                  code === "PAYROLL_TX_LIMIT_EXCEEDED" ||
                  code === "MISSING_SNAPSHOT_PARAMS"
                ? 400
                : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to create authoritative payroll snapshot.",
      });
    }
  });

  // P0-2.12: Backend-owned Atomic Payroll Cycle Sealing
  app.post("/api/payroll/cycles/:cycleId/seal", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireRecentReauth(300), requireModuleEntitlement("payroll"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await PayrollSealingAdminService.sealPayrollCycle({
        adminDb: getAdminFirestore(),
        actor: req.user,
        cycleId: req.params.cycleId,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "PAYROLL_SEAL_FAILED";
      const status =
        code === "PAYROLL_CYCLE_NOT_FOUND"
          ? 404
          : code === "CYCLE_ALREADY_SEALED" ||
              code === "CYCLE_CANCELLED_OR_REVERSED" ||
              code === "UNBALANCED_JOURNAL_ENTRY"
            ? 409
            : code === "MAKER_CHECKER_VIOLATION"
              ? 403
              : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to seal payroll cycle."
      });
    }
  });

  // P0-2.11: Backend-owned Atomic Payroll Cycle Reversal
  app.post("/api/payroll/cycles/:cycleId/reverse", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireRecentReauth(300), requireModuleEntitlement("payroll"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await PayrollReversalAdminService.reversePayrollCycle({
        adminDb: getAdminFirestore(),
        actor: req.user,
        cycleId: req.params.cycleId,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (error: any) {
      const code = error?.code || "PAYROLL_REVERSAL_FAILED";
      const status =
        code === "PAYROLL_CYCLE_NOT_FOUND"
          ? 404
          : code === "CYCLE_NOT_SEALED" || code === "CYCLE_ALREADY_REVERSED" || code === "UNBALANCED_JOURNAL_ENTRY"
            ? 409
            : code === "SEGREGATION_OF_DUTIES_VIOLATION"
              ? 403
              : mapLedgerErrorToStatus(code);
      return res.status(status).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Failed to reverse payroll cycle."
      });
    }
  });

  // =========================================================================
  // WORKSPACE / VENTES & FINANCES + EXPENSE CLAIMS + TAX POLICY GOVERNANCE
  // =========================================================================

  app.get("/api/workspace/context", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId =
        typeof req.query?.businessId === "string" ? req.query.businessId.trim() : undefined;
      const result = await WorkspaceOperationsAdminService.getWorkspaceContext({
        adminDb: getAdminFirestore(),
        actor: req.user,
        businessId
      });
      return res.status(200).json({ success: true, ...result });
    } catch (error: any) {
      const classified = classifyWorkspaceContextServerError(error, mapWorkspaceErrorToStatus);
      console.error("[API /api/workspace/context] Failed", {
        status: classified.httpStatus,
        code: classified.code,
        category: classified.category,
        detail: classified.sanitizedLogDetail
      });
      return res.status(classified.httpStatus).json({
        success: false,
        error: classified.code,
        code: classified.code,
        category: classified.category,
        message: classified.message
      });
    }
  });

  app.get("/api/workspace/transactions", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId =
        typeof req.query?.businessId === "string" ? req.query.businessId.trim() : undefined;
      const result = await WorkspaceOperationsAdminService.getScopedWorkspaceTransactions({
        adminDb: getAdminFirestore(),
        actor: req.user,
        businessId
      });
      return res.status(200).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "WORKSPACE_TRANSACTIONS_FAILED";
      return res.status(mapWorkspaceErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Impossible de récupérer vos opérations."
      });
    }
  });

  app.put("/api/workspace/settings", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await WorkspaceOperationsAdminService.updateWorkspaceSettings({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "WORKSPACE_SETTINGS_UPDATE_FAILED";
      return res.status(mapWorkspaceErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Impossible de mettre à jour les paramètres de l'espace."
      });
    }
  });

  app.post("/api/workspace/sales", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("commissionEngine"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "WORKSPACE_SALE_FAILED";
      return res.status(mapWorkspaceErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Impossible d'enregistrer l'opération commerciale."
      });
    }
  });

  app.get("/api/workspace/expense-claims", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
      const businessId =
        typeof req.query?.businessId === "string" ? req.query.businessId.trim() : undefined;
      const result = await WorkspaceOperationsAdminService.getWorkspaceContext({
        adminDb: getAdminFirestore(),
        actor: req.user,
        businessId
      });
      return res.status(200).json({
        success: true,
        businessId: result.businessId,
        expenseClaims: result.expenseClaims
      });
    } catch (error: any) {
      const code = error?.code || "EXPENSE_CLAIMS_FETCH_FAILED";
      return res.status(mapWorkspaceErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Impossible de charger les notes de frais."
      });
    }
  });

  app.post("/api/workspace/expense-claims", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await WorkspaceOperationsAdminService.createExpenseClaim({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "EXPENSE_CLAIM_CREATE_FAILED";
      return res.status(mapWorkspaceErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Impossible de créer la note de frais."
      });
    }
  });

  app.post(
    "/api/workspace/expense-claims/:claimId/submit",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    async (req: AuthenticatedRequest, res) => {
      try {
        const result = await WorkspaceOperationsAdminService.submitExpenseClaim({
          adminDb: getAdminFirestore(),
          actor: req.user,
          claimId: req.params.claimId,
          idempotencyKey: resolveIdempotencyKey(req),
          body: req.body || {}
        });
        return res.status(200).json({ success: true, ...result });
      } catch (error: any) {
        const code = error?.code || "EXPENSE_CLAIM_SUBMIT_FAILED";
        return res.status(mapWorkspaceErrorToStatus(code)).json({
          success: false,
          error: code,
          code,
          message: error?.message || "Impossible de soumettre la note de frais."
        });
      }
    }
  );

  app.post(
    "/api/workspace/expense-claims/:claimId/decision",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    async (req: AuthenticatedRequest, res) => {
      try {
        const result = await WorkspaceOperationsAdminService.decideExpenseClaim({
          adminDb: getAdminFirestore(),
          actor: req.user,
          claimId: req.params.claimId,
          idempotencyKey: resolveIdempotencyKey(req),
          body: req.body || {}
        });
        return res.status(200).json({ success: true, ...result });
      } catch (error: any) {
        const code = error?.code || "EXPENSE_CLAIM_DECISION_FAILED";
        return res.status(mapWorkspaceErrorToStatus(code)).json({
          success: false,
          error: code,
          code,
          message: error?.message || "Impossible de traiter la décision sur la note de frais."
        });
      }
    }
  );

  app.post(
    "/api/workspace/expense-claims/:claimId/post",
    authenticateToken,
    requireActiveUniqueSession,
    requireTrustedOperationalDevice,
    async (req: AuthenticatedRequest, res) => {
      try {
        const result = await WorkspaceOperationsAdminService.postExpenseClaimToLedger({
          adminDb: getAdminFirestore(),
          actor: req.user,
          claimId: req.params.claimId,
          idempotencyKey: resolveIdempotencyKey(req),
          body: req.body || {}
        });
        return res.status(200).json({ success: true, ...result });
      } catch (error: any) {
        const code = error?.code || "EXPENSE_CLAIM_POST_FAILED";
        return res.status(mapWorkspaceErrorToStatus(code)).json({
          success: false,
          error: code,
          code,
          message: error?.message || "Impossible de comptabiliser la note de frais."
        });
      }
    }
  );

  app.get("/api/payroll/tax-policy", authenticateToken, requireModuleEntitlement("payroll"), async (req: AuthenticatedRequest, res) => {
    try {
      const requestedBiz =
        typeof req.query?.businessId === "string"
          ? req.query.businessId.trim()
          : req.user?.business_id || "";
      const result = await WorkspaceOperationsAdminService.getPayrollTaxGovernance(
        getAdminFirestore(),
        requestedBiz,
        req.user
      );
      return res.status(200).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "PAYROLL_TAX_POLICY_READ_FAILED";
      return res.status(mapWorkspaceErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Impossible de charger la politique fiscale de paie."
      });
    }
  });

  app.put("/api/payroll/tax-policy", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireModuleEntitlement("payroll"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await WorkspaceOperationsAdminService.updatePayrollTaxGovernance({
        adminDb: getAdminFirestore(),
        actor: req.user,
        idempotencyKey: resolveIdempotencyKey(req),
        body: req.body || {}
      });
      return res.status(200).json({ success: true, ...result });
    } catch (error: any) {
      const code = error?.code || "PAYROLL_TAX_POLICY_UPDATE_FAILED";
      return res.status(mapWorkspaceErrorToStatus(code)).json({
        success: false,
        error: code,
        code,
        message: error?.message || "Impossible de mettre à jour la politique fiscale de paie."
      });
    }
  });

  // API endpoint: AI CFO Insights utilizing Gemini 3.5 Flash & Role-Based Governance (D1.1-R-03 Hardened)
  app.post("/api/cfo/analyze", authenticateToken, requireModuleEntitlement("aiCfo"), async (req: AuthenticatedRequest, res) => {
    let resolvedUserContext: IdentityUserContext | undefined;
    let userQuestion: string = "";
    let evaluation: any = undefined;

    try {
      const { business, branch, employees, ledger, attendance, payroll, userQuestion: rawQuestion, snapshot, userContext } = req.body || {};
      userQuestion = rawQuestion || "";

      if (userContext?.userId && userContext.userId !== req.user!.uid) {
        return res.status(403).json({
          error: "IDENTITY_SPOOFING_DETECTED",
          message: "userContext.userId must match the authenticated user."
        });
      }

      const candidateBizId =
        req.body?.businessId ??
        req.body?.business_id ??
        userContext?.businessId ??
        business?.id;
      const businessId = resolveServerRouteTenant(req, res, candidateBizId);
      if (!businessId) return;

      if (
        !req.user!.isSuperAdmin &&
        ((userContext?.businessId && userContext.businessId !== businessId) ||
          (business?.id && business.id !== businessId))
      ) {
        return res.status(403).json({
          error: "FORBIDDEN_TENANT_ACCESS",
          message: "Client is not authorized to analyze another tenant."
        });
      }

      const effectiveRole = req.user!.isSuperAdmin
        ? "SUPER_ADMIN"
        : (req.user!.role || "EMPLOYEE").toUpperCase();

      // Enforce server-authoritative branchId for branch-scoped roles (Gate 17B G17A2-P1-08)
      const serverBranchId =
        effectiveRole === "MANAGER"
          ? ((req.user as any)?.branchId || (req.user as any)?.branch_id || null)
          : (userContext?.branchId || branch?.id || null);

      resolvedUserContext = {
        userId: req.user!.uid,
        userName: req.user!.email || req.user!.uid,
        userEmail: req.user!.email || "",
        role: effectiveRole as any,
        businessId,
        branchId: serverBranchId,
        departmentId: userContext?.departmentId || null
      };

      // 1. GOVERNANCE INTERCEPTION & EVALUATION
      evaluation = AICFOPermissionEngine.evaluate(resolvedUserContext, userQuestion);

      if (!evaluation.allowed) {
        await AICFOAuditService.logAudit({
          business_id: resolvedUserContext.businessId,
          user_id: resolvedUserContext.userId,
          user_name: resolvedUserContext.userName,
          role: resolvedUserContext.role,
          branch_id: resolvedUserContext.branchId,
          department_id: resolvedUserContext.departmentId,
          question: userQuestion || "",
          data_accessed: evaluation.dataAccessed,
          permission_result: "DENIED",
          ai_response_type: "SECURITY_REFUSAL",
          security_level: evaluation.securityLevel,
          refusal_reason: evaluation.refusalReason
        }).catch(() => {});

        return res.json({
          summary: evaluation.refusalMessage || "🛡️ [SÉCURITÉ AI CFO] : Accès refusé en vertu de vos droits RBAC.",
          metrics: {
            cash_flow: "[ACCÈS REFUSÉ]",
            fraud_risk: "LOW",
            profit_ratio: "[MASQUÉ]",
            financial_health_score: 0
          },
          alerts: [
            {
              type: "warning",
              text: `Accès non autorisé aux données de niveau ${evaluation.securityLevel} pour le rôle ${resolvedUserContext.role}.`
            }
          ],
          recommendations: [
            `Périmètre d'intelligence autorisé pour le rôle ${resolvedUserContext.role} : ${evaluation.policy.allowedDataCategories.join(", ")}.`
          ],
          chartsData: [
            { name: "REVENUE", value: 0 },
            { name: "EXPENSE", value: 0 }
          ],
          predictions: {
            next_fortnight_payroll: 0,
            end_of_month_cash_flow: 0,
            absenteeism_rate_percentage: 0,
            budget_overrun_risk: "FAIBLE",
            estimated_monthly_profit: 0,
            forecast_justification: "Accès refusé par la gouvernance de sécurité AI CFO."
          }
        });
      }

      // 2. DATA MASKING & CONTEXT PREPARATION
      const maskedSnapshot = AICFODataMasking.maskSnapshot(snapshot, resolvedUserContext);
      const maskedLists = AICFODataMasking.maskRawDataLists({
        employees,
        ledger,
        attendance,
        payroll
      }, resolvedUserContext);

      if (!ai) {
        // Fallback intelligence if API Key is not set or shared
        const fallback = FinancialRatioEngine.calculate(req.body, "Non Activée");

        await AICFOAuditService.logAudit({
          business_id: resolvedUserContext.businessId,
          user_id: resolvedUserContext.userId,
          user_name: resolvedUserContext.userName,
          role: resolvedUserContext.role,
          branch_id: resolvedUserContext.branchId,
          department_id: resolvedUserContext.departmentId,
          question: userQuestion || "",
          data_accessed: evaluation.dataAccessed,
          permission_result: evaluation.permissionResult,
          ai_response_type: "HEURISTIC_FALLBACK",
          security_level: evaluation.securityLevel
        });

        return res.json({
          ...fallback,
          degradedMode: true,
          source: "DETERMINISTIC_FALLBACK",
          modelUsed: "DETERMINISTIC_FALLBACK",
        });
      }

      // Defensively clean and compress raw lists to prevent huge prompt text payloads
      const cleanEmployees = Array.isArray(maskedLists.employees)
        ? maskedLists.employees.slice(0, 50).map((e: any) => ({
            name: e.name || e.displayName,
            role: e.role,
            department: e.department,
            status: e.status,
            salary: e.salary || e.baseSalaryHtg || e.baseSalary
          }))
        : [];

      const cleanLedger = Array.isArray(maskedLists.ledger)
        ? maskedLists.ledger.slice(0, 50).map((t: any) => ({
            date: t.date,
            type: t.type,
            amount: t.amount,
            status: t.status,
            description: t.description ? t.description.slice(0, 50) : ""
          }))
        : [];

      const cleanAttendance = Array.isArray(maskedLists.attendance)
        ? maskedLists.attendance.slice(0, 50).map((a: any) => ({
            date: a.date,
            status: a.status,
            variance: a.variance
          }))
        : [];

      const cleanPayroll = Array.isArray(maskedLists.payroll)
        ? maskedLists.payroll.slice(0, 50).map((p: any) => ({
            employeeName: p.employeeName,
            baseSalary: p.baseSalaryHtg || p.baseSalary,
            netPaid: p.netPaid || p.netPaidHtg,
            cnss: p.cnssHtg || p.cnss,
            status: p.status
          }))
        : [];
        
      const deterministicMetrics = FinancialRatioEngine.calculate(req.body);

      const { systemInstruction, contextPayload } = AICFOSecureContextBuilder.buildPromptContext(
        resolvedUserContext,
        userQuestion || "",
        maskedSnapshot,
        { 
          employees: cleanEmployees, 
          ledger: cleanLedger, 
          attendance: cleanAttendance, 
          payroll: cleanPayroll,
          deterministicMetrics // Feed accurate math directly to the AI
        }
      );

      // Construct a highly detailed prompt containing all ERP active memory state
      const prompt = `${systemInstruction}

CONTEXT DATA PAYLOAD:
${contextPayload}

User Custom Inquiry/Question:
"${userQuestion || 'Procure-moi une analyse forensique globale de la rentabilité, d\'anomalies et d\'optimisation de la main d\'œuvre.'}"

Rules for the Haitian legal framework & ERP governance:
- Employer + Employee total CNSS is 6%.
- CNS contribution is 2%.
- Look closely at variance in hours: Negative variance means lost productivity, positive means overtime expense.
- Search for fraud risk: manual adjustments without reason, advances exceeding limits, unusual commissions.
- Respect all data masking rules in the context payload (do not invent unmasked values if marked [MASQUÉ]).

Respond ONLY with a structured JSON object in French/Kreyol matching this exact schema:
{
  "summary": "string - global expert synthesis, referencing the deterministic metrics provided in context",
  "metrics": {
    "cash_flow": "string",
    "fraud_risk": "string",
    "profit_ratio": "string",
    "financial_health_score": "number 0-100"
  },
  "alerts": [
    { "type": "info" | "warning" | "success", "text": "string" }
  ],
  "recommendations": [
    "string - actionable advice for expense optimization, salary forecasting, etc."
  ]
}`;

      let attempts = 0;
      let success = false;
      let finalParsedData: any = null;
      let lastError: any = null;
      let modelUsed: string = CFO_GEMINI_MODELS[0];
      const deadlineMs = Date.now() + CFO_ANALYZE_TIME_BUDGET_MS;

      while (attempts < 2 && !success && Date.now() < deadlineMs) {
        attempts++;
        try {
          const attemptPrompt = prompt + (attempts > 1 
            ? `\n\n(IMPORTANT RETRY INSTRUCTION: The previous attempt failed validation/parsing with error: "${lastError?.message || 'Invalid JSON'}".\nEnsure your response is absolutely valid JSON matching the exact schema with no trailing commas, no missing quotes, and no extra brackets.)`
            : "");

          const response = await executeWithBackoff(
            (modelOverride, abortSignal) => {
              const targetModel = modelOverride || CFO_GEMINI_MODELS[0];
              modelUsed = targetModel;
              return ai!.models.generateContent({
                model: targetModel,
                contents: attemptPrompt,
                config: {
                  responseMimeType: "application/json",
                  responseSchema: cfoGeminiSchema,
                  temperature: 0.2,
                  abortSignal,
                },
              });
            },
            1,
            300,
            CFO_GEMINI_MODELS,
            deadlineMs
          );

          let responseText = response.text?.trim() || "{}";
          let parsedData: any = null;
          
          try {
            parsedData = JSON.parse(responseText);
          } catch (parseErr) {
            console.warn("[CFO Parse] Standard JSON parse failed, trying repair...", parseErr);
            // Apply defensive cleaning and repair before matching braces
            let repairedText = repairJsonString(responseText);
            
            // Super-robust extraction of the first top-level matched JSON object
            const firstBrace = repairedText.indexOf('{');
            if (firstBrace !== -1) {
              let braceCount = 0;
              let inString = false;
              let escape = false;
              let foundEnd = false;
              let jsonEndIndex = -1;

              for (let i = firstBrace; i < repairedText.length; i++) {
                const char = repairedText[i];
                if (escape) {
                  escape = false;
                  continue;
                }
                if (char === '\\') {
                  escape = true;
                  continue;
                }
                if (char === '"') {
                  inString = !inString;
                  continue;
                }
                if (!inString) {
                  if (char === '{') {
                    braceCount++;
                  } else if (char === '}') {
                    braceCount--;
                    if (braceCount === 0) {
                      jsonEndIndex = i;
                      foundEnd = true;
                      break;
                    }
                  }
                }
              }

              if (foundEnd && jsonEndIndex !== -1) {
                repairedText = repairedText.substring(firstBrace, jsonEndIndex + 1);
              } else {
                // Fallback to substring from first to last brace
                const lastBrace = repairedText.lastIndexOf('}');
                if (lastBrace !== -1 && lastBrace >= firstBrace) {
                  repairedText = repairedText.substring(firstBrace, lastBrace + 1);
                }
              }
            }

            // Final cleanup step for trailing commas in extracted object
            repairedText = repairedText.replace(/,\s*([\]}])/g, '$1');
            parsedData = JSON.parse(repairedText);
          }

          // Zod schema validation pass
          const validationResult = cfoResponseSchema.safeParse(parsedData);
          if (validationResult.success) {
            finalParsedData = validationResult.data;
            finalParsedData.chartsData = deterministicMetrics.chartsData;
            finalParsedData.predictions = deterministicMetrics.predictions;
            success = true;
          } else {
            const formattedErrors = validationResult.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join(', ');
            throw new Error(`Zod validation failed: ${formattedErrors}`);
          }

        } catch (error: any) {
          lastError = error;
          const errMsg = String(error.message || error).toLowerCase();
          const isNetworkOrQuotaError = 
            errMsg.includes("fetch failed") ||
            errMsg.includes("failed to fetch") ||
            errMsg.includes("network") ||
            errMsg.includes("econnreset") ||
            errMsg.includes("etimedout") ||
            errMsg.includes("enotfound") ||
            errMsg.includes("socket hang up") ||
            errMsg.includes("connection") ||
            errMsg.includes("spending cap") || 
            errMsg.includes("spend cap") || 
            errMsg.includes("billing") || 
            errMsg.includes("quota") || 
            errMsg.includes("exceeded") || 
            errMsg.includes("resource_exhausted") || 
            errMsg.includes("429") ||
            errMsg.includes("503") ||
            errMsg.includes("unavailable") ||
            errMsg.includes("high demand") ||
            errMsg.includes("cfo_time_budget_exceeded") ||
            errMsg.includes("abort") ||
            errMsg.includes("timeout") ||
            errMsg.includes("overloaded");

          if (isNetworkOrQuotaError) {
            console.info("[AI CFO Analysis] Transient rate limit, timeout, or network event encountered. Activating local FinancialRatioEngine deterministic analysis.");
            break;
          }
          console.info(`[AI CFO Analysis Attempt ${attempts} Retry]: ${getCleanErrorMessage(error)}`);
        }
      }

      if (success && finalParsedData) {
        // Post-generation response filter pass
        finalParsedData.summary = AICFOResponseFilter.sanitizeResponseText(finalParsedData.summary, resolvedUserContext);
        if (Array.isArray(finalParsedData.recommendations)) {
          finalParsedData.recommendations = finalParsedData.recommendations.map((rec: string) =>
            AICFOResponseFilter.sanitizeResponseText(rec, resolvedUserContext)
          );
        }

        // Log successful audit
        await AICFOAuditService.logAudit({
          business_id: resolvedUserContext.businessId,
          user_id: resolvedUserContext.userId,
          user_name: resolvedUserContext.userName,
          role: resolvedUserContext.role,
          branch_id: resolvedUserContext.branchId,
          department_id: resolvedUserContext.departmentId,
          question: userQuestion || "",
          data_accessed: evaluation.dataAccessed,
          permission_result: evaluation.permissionResult,
          ai_response_type: "GEMINI_AI",
          security_level: evaluation.securityLevel
        });

        res.json({
          ...finalParsedData,
          degradedMode: false,
          source: "GEMINI_AI",
          modelUsed,
        });
      } else {
        throw lastError || new Error("Failed to generate valid JSON meeting the schema requirements within the CFO time budget.");
      }

    } catch (error: any) {
      const cleanMessage = getCleanErrorMessage(error);
      const lowerClean = cleanMessage.toLowerCase();
      const isSpendCap = lowerClean.includes("spending cap") || lowerClean.includes("spend cap") || lowerClean.includes("resource_exhausted") || lowerClean.includes("429") || lowerClean.includes("quota") || lowerClean.includes("exceeded") || lowerClean.includes("rate-limits");
      if (isSpendCap) {
        console.info("[AI CFO Service] API quota / monthly spending cap reached. Activating local deterministic FinancialRatioEngine fallback.");
      } else {
        console.info("[AI CFO Service] Activating local deterministic FinancialRatioEngine fallback:", cleanMessage);
      }
      try {
        // Fail-closed: NEVER serve deterministic fallback if identity or RBAC evaluation did not succeed
        if (!resolvedUserContext || !evaluation?.allowed) {
          return res.status(403).json({
            error: "AI_CFO_ACCESS_DENIED",
            message: "Analyse AI CFO refusée : contexte d'autorisation non validé."
          });
        }

        const fallbackPayload = FinancialRatioEngine.calculate(req.body || {}, cleanMessage);
        if (typeof fallbackPayload?.summary === "string") {
          fallbackPayload.summary = AICFOResponseFilter.sanitizeResponseText(
            fallbackPayload.summary,
            resolvedUserContext
          );
        }
        if (Array.isArray(fallbackPayload?.recommendations)) {
          fallbackPayload.recommendations = fallbackPayload.recommendations.map((rec: string) =>
            AICFOResponseFilter.sanitizeResponseText(rec, resolvedUserContext)
          );
        }

        await AICFOAuditService.logAudit({
          business_id: resolvedUserContext.businessId,
          user_id: resolvedUserContext.userId,
          user_name: resolvedUserContext.userName,
          role: resolvedUserContext.role,
          branch_id: resolvedUserContext.branchId,
          department_id: resolvedUserContext.departmentId,
          question: userQuestion || "",
          data_accessed: evaluation.dataAccessed || [],
          permission_result: evaluation.permissionResult || "ALLOWED",
          ai_response_type: "HEURISTIC_FALLBACK",
          security_level: evaluation.securityLevel || "L1_PUBLIC"
        }).catch(() => {});

        return res.json({
          ...fallbackPayload,
          degradedMode: true,
          source: "DETERMINISTIC_FALLBACK",
          modelUsed: "DETERMINISTIC_FALLBACK",
        });
      } catch (fatalError: any) {
        console.error("Fatal unhandled error in /api/cfo/analyze:", fatalError);
        return res.status(500).json({
          error: "INTERNAL_SERVER_ERROR",
          message: "Failed to generate AI CFO analysis."
        });
      }
    }
  });

  // Server-authoritative Governance Data Export (RBAC + Tenant Isolation + Mandatory Admin SDK Audit)
  app.post("/api/governance/export", authenticateToken, requireActiveUniqueSession, requireTrustedOperationalDevice, requireRecentReauth(300), requireModuleEntitlement("auditVault"), async (req: AuthenticatedRequest, res) => {
    try {
      const requestedBizId = req.body?.businessId ?? req.body?.business_id;
      const businessId = resolveServerRouteTenant(req, res, requestedBizId);
      if (!businessId) return;

      const result = await executeGovernanceExport({
        adminDb: getAdminFirestore(),
        businessId,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email,
        actorRole: req.user!.role,
        isSuperAdmin: req.user!.isSuperAdmin,
        category: req.body?.category,
        format: req.body?.format,
        ipAddress: req.ip || "SERVER",
        userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "UNKNOWN",
      });

      return res.status(200).json(result);
    } catch (err: any) {
      if (err instanceof GovernanceExportError) {
        return res.status(err.statusCode).json({ error: err.code, message: err.message });
      }
      console.error("[/api/governance/export] Unexpected error:", err);
      return res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: err?.message || "Governance export failed.",
      });
    }
  });

  // Dedicated endpoint to generate 3-paragraph executive narratives with semantic formatting and NO technical IDs (D1.1-R-03 Hardened)
  app.post("/api/cfo/narrative", authenticateToken, requireModuleEntitlement("aiCfo"), async (req: AuthenticatedRequest, res) => {
    try {
      const { snapshot, business, branch, userContext } = req.body || {};

      if (userContext?.userId && userContext.userId !== req.user!.uid) {
        return res.status(403).json({
          error: "IDENTITY_SPOOFING_DETECTED",
          message: "userContext.userId must match the authenticated user."
        });
      }

      const candidateBizId =
        req.body?.businessId ??
        req.body?.business_id ??
        userContext?.businessId ??
        business?.id;
      const businessId = resolveServerRouteTenant(req, res, candidateBizId);
      if (!businessId) return;

      if (
        !req.user!.isSuperAdmin &&
        ((userContext?.businessId && userContext.businessId !== businessId) ||
          (business?.id && business.id !== businessId))
      ) {
        return res.status(403).json({
          error: "FORBIDDEN_TENANT_ACCESS",
          message: "Client is not authorized to generate narrative for another tenant."
        });
      }

      const effectiveRole = req.user!.isSuperAdmin
        ? "SUPER_ADMIN"
        : (req.user!.role || "EMPLOYEE").toUpperCase();

      const resolvedUserContext: IdentityUserContext = {
        userId: req.user!.uid,
        userName: req.user!.email || req.user!.uid,
        userEmail: req.user!.email || "",
        role: effectiveRole as any,
        businessId,
        branchId: userContext?.branchId || branch?.id || null,
        departmentId: userContext?.departmentId || null
      };

      const evaluation = AICFOPermissionEngine.evaluate(resolvedUserContext, "narrative executive analysis");

      if (!evaluation.allowed) {
        return res.json({
          paragraphs: [
            `🛡️ [SÉCURITÉ AI CFO] : Consultation du rapport exécutif restreinte.`,
            `En vertu de votre rôle (${resolvedUserContext.role}), l'accès aux synthèses financières consolidees nécessite des privilèges étendus.`,
            `Veuillez consulter votre responsable hiérarchique ou l'administrateur du compte.`
          ]
        });
      }

      const maskedSnapshot = AICFODataMasking.maskSnapshot(snapshot, resolvedUserContext);
      if (!ai) {
        // High fidelity rule-based narrative fallback when offline or no API key is set
        return res.json({
          paragraphs: [
            `L'analyseur opérationnel FinOps (Moteur Heuristique locale) indique que pour la période de ${snapshot?.period || "ce mois"}, les revenus s'élèvent à ${(snapshot?.revenue?.currentValue || 0).toLocaleString()} HTG et les charges à ${(snapshot?.expenses?.currentValue || 0).toLocaleString()} HTG, dégageant un résultat de ${(snapshot?.profit?.currentValue || 0).toLocaleString()} HTG.`,
            `L'efficacité globale de vos succursales s'accompagne d'un taux de présence moyen de ${(snapshot?.attendanceRate?.currentValue || 85).toFixed(1)}%. Le taux d'absence reste contenu à ${(snapshot?.absenceRate?.currentValue || 5).toFixed(1)}%.`,
            `Recommandation stratégique locale : Continuez de surveiller l'évolution du taux d'heures supplémentaires par département et planifiez la validation de tous les pointages suspects avant la prochaine quinzaine.`
          ]
        });
      }

      const snapshotSummary = `
        - Période: ${snapshot?.period || "Non définie"}
        - Revenus: ${snapshot?.revenue?.currentValue || 0} HTG (Tendance: ${snapshot?.revenue?.trend || "Stable"})
        - Dépenses: ${snapshot?.expenses?.currentValue || 0} HTG (Tendance: ${snapshot?.expenses?.trend || "Stable"})
        - Profit Net: ${snapshot?.profit?.currentValue || 0} HTG (Tendance: ${snapshot?.profit?.trend || "Stable"})
        - Effectif Actif: ${snapshot?.activeStaff?.currentValue || 0} employés
        - Taux de Présence: ${snapshot?.attendanceRate?.currentValue || 0}%
        - Taux de Retard: ${snapshot?.latenessRate?.currentValue || 0}%
        - Taux d'Absence: ${snapshot?.absenceRate?.currentValue || 0}%
        - Coût de la Paie: ${snapshot?.payrollCost?.currentValue || 0} HTG
        - Performance des succursales: ${JSON.stringify(snapshot?.branchPerformance || [])}
        - Performance des départements: ${JSON.stringify(snapshot?.departmentPerformance || [])}
        - Anomalies détectées: ${JSON.stringify(snapshot?.anomalies || [])}
      `;

      const prompt = `You are the Lead Enterprise CFO for Haitian SMEs running on the FinOps 'Tek Pou Nou' ERP platform.
Analyse this consolidated business analytics snapshot for the enterprise:
Business Name: "${business?.name || 'Client Enterprise'}"
Branch Filter Context: "${branch?.name || 'Toutes les succursales'}"

SNAPSHOT CONSOLIDATED PERFORMANCE MEMORY:
${snapshotSummary}

CRITICAL EXECUTION RULES:
1. Provide exactly three (3) distinct, highly professional, action-oriented, and analytical paragraphs summarizing the operational insights, financial performance, and HR/attendance situation.
2. The narrative language must be professional French (or Haitian Creole if extremely context-appropriate, but default to French).
3. STRICT CONSTRAINT ON TECHNICAL IDENTIFIERS: You MUST NOT output any technical database IDs, keys, or UUIDs (such as "b_1", "d_k", "branch_2", "emp_50", "dep_b_k", etc.). Use clean, semantic, and human-readable names for departments, branches, and employees. Translate any technical keys into elegant human-readable references.
4. Output your response as a JSON array of exactly 3 strings (the 3 paragraphs) under the key "paragraphs".
Do not include any Markdown wrap, just raw valid JSON.

Schema:
{
  "paragraphs": ["Paragraph 1 text", "Paragraph 2 text", "Paragraph 3 text"]
}`;

      if (!ai) {
        throw new Error("Gemini AI client is not initialized.");
      }

      const narrativeDeadlineMs = Date.now() + CFO_NARRATIVE_TIME_BUDGET_MS;
      const response = await executeWithBackoff(
        (modelOverride, abortSignal) =>
          ai!.models.generateContent({
            model: modelOverride || CFO_GEMINI_MODELS[0],
            contents: prompt,
            config: {
              responseMimeType: "application/json",
              temperature: 0.3,
              abortSignal,
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  paragraphs: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING }
                  }
                },
                required: ["paragraphs"]
              }
            }
          }),
        1,
        300,
        CFO_GEMINI_MODELS,
        narrativeDeadlineMs
      );

      const responseText = response.text?.trim() || "{}";
      const parsedData = JSON.parse(responseText);
      
      if (parsedData && Array.isArray(parsedData.paragraphs)) {
        return res.json(parsedData);
      } else {
        throw new Error("Response validation failed: expected 'paragraphs' array");
      }
    } catch (error: any) {
      const cleanMessage = getCleanErrorMessage(error);
      const lowerClean = cleanMessage.toLowerCase();
      const isSpendCap = lowerClean.includes("spending cap") || lowerClean.includes("spend cap") || lowerClean.includes("resource_exhausted") || lowerClean.includes("429") || lowerClean.includes("quota") || lowerClean.includes("exceeded") || lowerClean.includes("rate-limits");
      if (isSpendCap) {
        console.info("[CFO Narrative Endpoint] Monthly AI quota or spending cap reached. Activating local heuristic fallback narrative.");
      } else {
        console.info("[CFO Narrative Endpoint] Using local heuristic fallback narrative:", cleanMessage);
      }
      const snapshot = req.body?.snapshot;
      return res.json({
        paragraphs: [
          `L'analyseur opérationnel FinOps (Moteur Heuristique locale) indique que pour la période de ${snapshot?.period || "ce mois"}, les revenus s'élèvent à ${(snapshot?.revenue?.currentValue || 0).toLocaleString()} HTG et les charges à ${(snapshot?.expenses?.currentValue || 0).toLocaleString()} HTG, dégageant un résultat de ${(snapshot?.profit?.currentValue || 0).toLocaleString()} HTG.`,
          `L'efficacité globale de vos succursales s'accompagne d'un taux de présence moyen de ${(snapshot?.attendanceRate?.currentValue || 85).toFixed(1)}%. Le taux d'absence reste contenu à ${(snapshot?.absenceRate?.currentValue || 5).toFixed(1)}%.`,
          `Recommandation stratégique locale : Continuez de surveiller l'évolution du taux d'heures supplémentaires par département et planifiez la validation de tous les pointages suspects avant la prochaine quinzaine.`
        ]
      });
    }
  });

  // Catch-all for API endpoints to ensure JSON response instead of HTML SPA fallback
  app.use("/api", (req, res) => {
    res.status(404).json({ error: `Endpoint ${req.method} ${req.originalUrl} not found`, success: false });
  });

  // Global Express JSON Error Handler to guarantee sanitized JSON responses for all /api requests (D1.1-R-06)
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error(`[API Error Handler] ${req.method} ${req.originalUrl}:`, err);
    if (res.headersSent) {
      return next(err);
    }
    const statusCode =
      typeof err?.status === "number"
        ? err.status
        : typeof err?.statusCode === "number"
          ? err.statusCode
          : 500;
    res.status(statusCode).json({
      error: statusCode >= 500 ? "INTERNAL_SERVER_ERROR" : "REQUEST_ERROR",
      message: statusCode >= 500 ? "An unexpected server error occurred." : "Invalid request.",
      success: false
    });
  });

  // Serve static files and integrate Vite middlewares (when not running inside Vercel serverless functions or Vitest)
  let activeVitePromise: Promise<any> | null = null;
  if (!process.env.VERCEL && !process.env.VITEST && process.env.NODE_ENV !== "test") {
    if (process.env.NODE_ENV !== "production") {
      let resolvedVite: any = null;
      const disableWatch = process.env.DISABLE_HMR === "true" || Boolean(process.env.K_SERVICE);
      activeVitePromise = import("vite")
        .then(({ createServer: createViteServer }) =>
          createViteServer({
            optimizeDeps: {
              holdUntilCrawlEnd: false
            },
            server: {
              middlewareMode: true,
              hmr: false,
              ws: false,
              ...(disableWatch ? { watch: null } : {})
            },
            appType: "spa",
          })
        )
        .then((vite) => {
          resolvedVite = vite;
          return vite;
        });

      activeVitePromise.catch((err) => {
        console.error("❌ Vite middleware initialization failed:", err);
      });

      app.use(async (req, res, next) => {
        try {
          const vite = resolvedVite || (await activeVitePromise);
          return vite.middlewares(req, res, next);
        } catch (err) {
          if (!res.headersSent) {
            return res.status(503).json({
              error: "DEV_SERVER_INITIALIZING",
              message: "Frontend dev middleware failed to initialize."
            });
          }
          return next(err);
        }
      });
    } else {
      const distPath = path.join(process.cwd(), "dist");
      app.use(express.static(distPath));
      app.get("*", (req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    }
  }

  (app as any)._vitePromise = activeVitePromise;
  return app;
}

export async function startServer() {
  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT) || 3000;
  const PORT =
    process.env.NODE_ENV !== "production" || (nginxPort && envPort === nginxPort)
      ? defaultAppPort
      : envPort || defaultAppPort;
  const app = await createApp();

  const listenWithRetry = (retriesLeft = 10, delayMs = 500): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      const server = app.listen(PORT, "0.0.0.0", () => {
        console.log(`🚀 FinOps Server running on http://0.0.0.0:${PORT}`);
        resolve();
      });

      server.on("error", (err: any) => {
        if (err.code === "EADDRINUSE" && retriesLeft > 0) {
          console.warn(`⚠️ Port ${PORT} is currently in use, retrying in ${delayMs}ms... (${retriesLeft} retries left)`);
          setTimeout(() => {
            listenWithRetry(retriesLeft - 1, delayMs)
              .then(resolve)
              .catch(reject);
          }, delayMs);
        } else if (err.code === "EADDRINUSE") {
          console.error(`❌ Critical server startup error: Port ${PORT} is already in use.`);
          reject(err);
        } else {
          console.error("❌ Critical server startup error:", err);
          reject(err);
        }
      });

      let shuttingDown = false;
      const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;

        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
          process.exit(0);
        }, 1000);
        forceTimer.unref();

        server.closeIdleConnections?.();
        const vitePromise: Promise<any> | null = (app as any)._vitePromise || null;
        Promise.resolve(vitePromise)
          .then((vite) => vite?.close?.())
          .catch(() => undefined)
          .finally(() => {
            server.close(() => {
              clearTimeout(forceTimer);
              process.exit(0);
            });
          });
      };

      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    });
  };

  return listenWithRetry();
}

// Auto-boot standalone server if not in Vercel serverless runtime or Vitest test runner
if (!process.env.VERCEL && !process.env.VITEST && process.env.NODE_ENV !== "test") {
  process.on("unhandledRejection", (reason) => {
    serverError("[UnhandledRejection] Non-fatal async rejection caught in server runtime:", reason);
  });
  process.on("uncaughtException", (err: any) => {
    serverError("[UncaughtException] Caught in server runtime:", err);
    if (err?.code === "EADDRINUSE") {
      process.exit(1);
    }
  });

  startServer().catch(err => {
    console.error("CRITICAL SERVER STARTUP ERROR:", err);
    process.exit(1);
  });
}
