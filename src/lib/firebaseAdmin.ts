import {
  initializeApp,
  getApp,
  getApps,
  deleteApp,
  cert,
  applicationDefault,
  AppOptions,
  App,
  Credential,
  GoogleOAuthAccessToken
} from "firebase-admin/app";
import { getFirestore as getAdminSdkFirestore, Firestore } from "firebase-admin/firestore";
import { getAuth, Auth } from "firebase-admin/auth";
import { getStorage } from "firebase-admin/storage";
import {
  BaseExternalAccountClient,
  GoogleAuth,
  IdentityPoolClient,
  IdentityPoolClientOptions
} from "google-auth-library";
import { Firestore as CloudFirestore } from "@google-cloud/firestore";
import { exchangeVercelOidcToken, getVercelOidcToken } from "@vercel/oidc";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { sanitizeErrorMessageForLogs } from "./firebaseErrorClassifier";
import {
  extractVercelOidcTokenFromHeaders,
  getRequestScopedVercelOidcToken,
  runWithVercelOidcToken
} from "./vercelOidcContext";
export { extractVercelOidcTokenFromHeaders, runWithVercelOidcToken };

// Ensure environment variables from .env.local and .env are loaded in local dev
dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

export interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

export type FirebaseCredentialSource =
  | "emulator_only"
  | "cloud_run_adc"
  | "vercel_wif"
  | "env_split_key"
  | "google_application_credentials"
  | "service_account_json_env"
  | "local_key_file"
  | "local_adc_fallback";

export interface VercelWifConfigSummary {
  projectNumber: string;
  poolId: string;
  providerId: string;
  serviceAccountEmail: string;
  audience: string;
  impersonationUrl: string;
}

export interface FirebaseAdminResolutionResult {
  projectId: string;
  firestoreDatabaseId?: string;
  runtime: "cloud_run" | "vercel" | "local";
  credentialSource: FirebaseCredentialSource;
  options: AppOptions;
  wifConfig?: VercelWifConfigSummary;
  wifAuthClient?: GrpcCompatibleWifAuthClient;
}

export interface ResolveFirebaseAdminOptions {
  oidcTokenSupplier?: () => Promise<string>;
}

export class GrpcCompatibleWifAuthClient extends IdentityPoolClient {
  override async getRequestHeaders(
    _url?: string | URL
  ): Promise<Headers & Record<string, string>> {
    const headers = await super.getRequestHeaders();
    headers.forEach((value, key) => {
      Object.defineProperty(headers, key, {
        configurable: true,
        enumerable: true,
        value
      });
    });
    return headers as Headers & Record<string, string>;
  }
}

const DEFAULT_PROJECT_ID = "finopsht";
const DEFAULT_FIRESTORE_DATABASE_ID =
  "ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a";

export const EXPECTED_PREVIEW_PROJECT_ID = "finopsht-preview";
export const EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID = "finopsht-preview-db";
const PRODUCTION_PROJECT_NUMBER = "231531725507";
const PRODUCTION_SERVICE_ACCOUNT_DOMAIN = "@finopsht.iam.gserviceaccount.com";

export const VERCEL_WIF_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/datastore",
  "https://www.googleapis.com/auth/identitytoolkit",
  "https://www.googleapis.com/auth/userinfo.email"
];

export const EXPECTED_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
export const EXPECTED_FIRESTORE_EMULATOR_HOST = "127.0.0.1:8088";

function isJwtVisiblyExpired(token: string, bufferMs = 5000): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    if (typeof payload?.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000 <= Date.now() + bufferMs;
    }
  } catch {
    return false;
  }
  return false;
}

function formatSafeWifErrorDetail(err: any): { meta: string; detail: string } {
  const httpStatusRaw = err?.response?.status ?? err?.status ?? err?.statusCode;
  const httpStatus =
    typeof httpStatusRaw === "number" && Number.isFinite(httpStatusRaw) ? httpStatusRaw : undefined;

  const responseData = err?.response?.data;
  const oauthError =
    typeof responseData?.error === "string"
      ? responseData.error.trim()
      : typeof responseData?.error?.status === "string"
        ? responseData.error.status.trim()
        : undefined;
  const rawCode =
    typeof err?.code === "string" && err.code.trim()
      ? err.code.trim()
      : typeof err?.code === "number"
        ? String(err.code)
        : undefined;

  const metaParts: string[] = [];
  if (httpStatus) metaParts.push(`HTTP ${httpStatus}`);
  const primaryCode = oauthError || rawCode;
  if (primaryCode && primaryCode !== String(httpStatus || "")) {
    metaParts.push(primaryCode);
  }

  const rawDescription =
    typeof responseData?.error_description === "string"
      ? responseData.error_description
      : typeof responseData?.error?.message === "string"
        ? responseData.error.message
        : typeof err?.message === "string"
          ? err.message
          : String(err || "unknown");

  const sanitized = sanitizeErrorMessageForLogs(rawDescription);
  return {
    meta: metaParts.length > 0 ? ` (${metaParts.join(" ")})` : "",
    detail: sanitized || "unknown"
  };
}

let cachedAppletConfig: FirebaseAppletConfig | null = null;
let adminApp: App | null = null;
let cachedResolvedConfig: FirebaseAdminResolutionResult | null = null;
let cachedWifFirestore: Firestore | null = null;
let cachedEmulatorFirestore: Firestore | null = null;

/**
 * Resets cached Firebase Admin state (intended strictly for isolated unit tests).
 */
export async function resetFirebaseAdminStateForTests(): Promise<void> {
  cachedAppletConfig = null;
  adminApp = null;
  cachedResolvedConfig = null;
  cachedWifFirestore = null;
  cachedEmulatorFirestore = null;
  const apps = getApps();
  await Promise.all(apps.map((app) => deleteApp(app).catch(() => undefined)));
}

/**
 * Dynamically reads firebase-applet-config.json without ESM static JSON imports
 * (required for Node 22 ESM compatibility and CJS server bundling).
 */
export function readFirebaseAppletConfig(): FirebaseAppletConfig {
  if (cachedAppletConfig) {
    return cachedAppletConfig;
  }

  const candidatePaths = [
    path.resolve(process.cwd(), "firebase-applet-config.json"),
    typeof __dirname !== "undefined"
      ? path.resolve(__dirname, "firebase-applet-config.json")
      : "",
    typeof __dirname !== "undefined"
      ? path.resolve(__dirname, "../firebase-applet-config.json")
      : "",
    typeof __dirname !== "undefined"
      ? path.resolve(__dirname, "../../firebase-applet-config.json")
      : ""
  ].filter(Boolean);

  for (const candidate of candidatePaths) {
    try {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf-8"));
        cachedAppletConfig = {
          projectId: typeof parsed?.projectId === "string" ? parsed.projectId.trim() : undefined,
          firestoreDatabaseId:
            typeof parsed?.firestoreDatabaseId === "string"
              ? parsed.firestoreDatabaseId.trim()
              : undefined
        };
        return cachedAppletConfig;
      }
    } catch {
      // Continue trying fallback paths
    }
  }

  cachedAppletConfig = {
    projectId: DEFAULT_PROJECT_ID,
    firestoreDatabaseId: DEFAULT_FIRESTORE_DATABASE_ID
  };
  return cachedAppletConfig;
}

/**
 * Normalizes PEM private keys stored in Vercel / dotenv environments
 * where newlines are escaped as literal `\n` sequences.
 */
export function normalizeAdminPrivateKey(rawKey: string): string {
  let normalized = rawKey.trim();
  if (
    (normalized.startsWith('"') && normalized.endsWith('"')) ||
    (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1);
  }
  normalized = normalized.replace(/\\n/g, "\n");
  return normalized;
}

/**
 * Validates and builds the Google ExternalAccountClient JSON configuration for Vercel OIDC WIF.
 * Never invokes the OIDC token supplier during construction.
 */
export function buildVercelWifExternalAccountConfig(
  params: {
    projectNumber: string;
    poolId: string;
    providerId: string;
    serviceAccountEmail: string;
  },
  oidcTokenSupplier?: () => Promise<string>
): {
  summary: VercelWifConfigSummary;
  externalAccountConfig: IdentityPoolClientOptions;
} {
  const projectNumber = params.projectNumber.trim();
  const poolId = params.poolId.trim();
  const providerId = params.providerId.trim();
  const serviceAccountEmail = params.serviceAccountEmail.trim();

  if (!/^\d+$/.test(projectNumber)) {
    throw new Error("FIREBASE_ADMIN_INVALID_WIF_CONFIG: GCP_PROJECT_NUMBER must be numeric.");
  }
  if (!/^[a-zA-Z0-9-]+$/.test(poolId)) {
    throw new Error(
      "FIREBASE_ADMIN_INVALID_WIF_CONFIG: GCP_WORKLOAD_IDENTITY_POOL_ID contains invalid characters."
    );
  }
  if (!/^[a-zA-Z0-9-]+$/.test(providerId)) {
    throw new Error(
      "FIREBASE_ADMIN_INVALID_WIF_CONFIG: GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID contains invalid characters."
    );
  }
  if (!/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(serviceAccountEmail)) {
    throw new Error(
      "FIREBASE_ADMIN_INVALID_WIF_CONFIG: GCP_SERVICE_ACCOUNT_EMAIL is not a valid email address."
    );
  }

  const audience = `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${poolId}/providers/${providerId}`;
  const impersonationUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccountEmail}:generateAccessToken`;
  const resolveOidcToken =
    oidcTokenSupplier ??
    (async () => {
      const configuredAudience = process.env.VERCEL_OIDC_AUDIENCE?.trim() || undefined;
      const alsToken = getRequestScopedVercelOidcToken();
      if (alsToken && !isJwtVisiblyExpired(alsToken)) {
        if (configuredAudience) {
          return await exchangeVercelOidcToken({
            token: alsToken,
            audience: configuredAudience
          });
        }
        return alsToken;
      }
      return await getVercelOidcToken(configuredAudience ? { audience: configuredAudience } : undefined);
    });

  const externalAccountConfig: IdentityPoolClientOptions = {
    type: "external_account",
    audience,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: impersonationUrl,
    scopes: VERCEL_WIF_OAUTH_SCOPES,
    subject_token_supplier: {
      getSubjectToken: async () => {
        try {
          const oidcToken = await resolveOidcToken();
          if (!oidcToken || typeof oidcToken !== "string") {
            throw new Error(
              "VERCEL_WIF_OIDC_UNAVAILABLE: Unable to acquire Vercel OIDC token from request context."
            );
          }
          return oidcToken;
        } catch (err: any) {
          const rawMessage = typeof err?.message === "string" ? err.message : "";
          if (rawMessage.startsWith("VERCEL_WIF_OIDC_UNAVAILABLE")) {
            throw err;
          }
          const { meta, detail } = formatSafeWifErrorDetail(err);
          throw new Error(`VERCEL_WIF_OIDC_UNAVAILABLE${meta}: ${detail}`);
        }
      }
    }
  };

  return {
    summary: {
      projectNumber,
      poolId,
      providerId,
      serviceAccountEmail,
      audience,
      impersonationUrl
    },
    externalAccountConfig
  };
}

/**
 * Firebase Admin Credential adapter wrapping Google's BaseExternalAccountClient.
 * Maps { token } + credentials.expiry_date into Firebase Admin's { access_token, expires_in }.
 */
export class EmulatorOnlyCredential implements Credential {
  async getAccessToken(): Promise<GoogleOAuthAccessToken> {
    return {
      access_token: "owner",
      expires_in: 3600
    };
  }
}

export class VercelWifCredential implements Credential {
  constructor(private readonly externalAccountClient: BaseExternalAccountClient) {}

  async getAccessToken(): Promise<GoogleOAuthAccessToken> {
    let tokenResponse: { token?: string | null };
    try {
      tokenResponse = await this.externalAccountClient.getAccessToken();
    } catch (err: any) {
      const rawMessage = typeof err?.message === "string" ? err.message : "";
      if (
        rawMessage.startsWith("VERCEL_WIF_OIDC_UNAVAILABLE") ||
        rawMessage.startsWith("VERCEL_WIF_TOKEN_ERROR")
      ) {
        throw err;
      }
      const { meta, detail } = formatSafeWifErrorDetail(err);
      throw new Error(`VERCEL_WIF_TOKEN_EXCHANGE_FAILED${meta}: ${detail}`);
    }

    const accessToken = tokenResponse?.token;
    if (!accessToken || typeof accessToken !== "string") {
      throw new Error(
        "VERCEL_WIF_TOKEN_ERROR: ExternalAccountClient did not return a valid Google access token."
      );
    }

    const expiryDate = this.externalAccountClient.credentials?.expiry_date;
    const expiresIn =
      typeof expiryDate === "number" && Number.isFinite(expiryDate)
        ? Math.max(1, Math.ceil((expiryDate - Date.now()) / 1000))
        : 3600;

    return {
      access_token: accessToken,
      expires_in: expiresIn
    };
  }
}

/**
 * Converts Fetch Headers (returned by google-auth-library v10+) or plain objects
 * into an enumerable Record<string, string> required by @grpc/grpc-js (Object.keys)
 * and google-gax REST fallback ({ ...authHeader }).
 */
export function normalizeAuthHeadersToRecord(
  rawHeaders: Headers | Record<string, string> | Iterable<[string, string]> | null | undefined
): Record<string, string> {
  const record: Record<string, string> = {};
  if (!rawHeaders) {
    return record;
  }
  if (typeof (rawHeaders as Headers).forEach === "function") {
    (rawHeaders as Headers).forEach((value, key) => {
      if (key && value !== undefined && value !== null) {
        record[key] = String(value);
      }
    });
    return record;
  }
  for (const [key, value] of Object.entries(rawHeaders as Record<string, unknown>)) {
    if (key && value !== undefined && value !== null) {
      record[key] = String(value);
    }
  }
  return record;
}


function inspectVercelWifEnv(env: NodeJS.ProcessEnv): {
  complete: boolean;
  anyProvided: boolean;
  missing: string[];
  params?: {
    projectNumber: string;
    poolId: string;
    providerId: string;
    serviceAccountEmail: string;
  };
} {
  const entries = [
    ["GCP_PROJECT_NUMBER", env.GCP_PROJECT_NUMBER?.trim() || ""],
    ["GCP_WORKLOAD_IDENTITY_POOL_ID", env.GCP_WORKLOAD_IDENTITY_POOL_ID?.trim() || ""],
    [
      "GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID",
      env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID?.trim() || ""
    ],
    ["GCP_SERVICE_ACCOUNT_EMAIL", env.GCP_SERVICE_ACCOUNT_EMAIL?.trim() || ""]
  ] as const;

  const missing = entries.filter(([, val]) => !val).map(([key]) => key);
  const anyProvided = missing.length < entries.length;
  const complete = missing.length === 0;

  if (!complete) {
    return { complete: false, anyProvided, missing };
  }

  return {
    complete: true,
    anyProvided: true,
    missing: [],
    params: {
      projectNumber: entries[0][1],
      poolId: entries[1][1],
      providerId: entries[2][1],
      serviceAccountEmail: entries[3][1]
    }
  };
}

/**
 * Resolves Firebase Admin SDK AppOptions across Cloud Run, Vercel (WIF or static fallback), and Local runtimes.
 * Never logs or exposes OIDC tokens, access tokens, private keys, or sensitive secrets in errors.
 */
export function resolveFirebaseAdminConfig(
  env: NodeJS.ProcessEnv = process.env,
  resolveOptions?: ResolveFirebaseAdminOptions
): FirebaseAdminResolutionResult {
  const isEmulatorOnly = env.FINOPS_EMULATOR_ONLY?.trim().toLowerCase() === "true";
  const isAiStudio = Boolean(env.K_SERVICE) && String(env.K_SERVICE).startsWith("ais-");
  const isCloudRun = Boolean(env.K_SERVICE) && !isAiStudio;
  const isVercel = !isAiStudio && !isCloudRun && (env.VERCEL === "1" || Boolean(env.VERCEL_ENV));
  const isVercelPreview =
    !isEmulatorOnly && isVercel && env.VERCEL_ENV?.trim().toLowerCase() === "preview";

  // Strict fail-closed emulator-only mode: must be evaluated before ANY cloud/ADC/WIF path
  if (isEmulatorOnly) {
    const firebaseConfig = readFirebaseAppletConfig();
    const firestoreDatabaseId =
      firebaseConfig.firestoreDatabaseId || DEFAULT_FIRESTORE_DATABASE_ID;
    const authHost = env.FIREBASE_AUTH_EMULATOR_HOST?.trim() || "";
    if (!authHost) {
      throw new Error(
        `FIREBASE_ADMIN_EMULATOR_HOST_MISSING: FIREBASE_AUTH_EMULATOR_HOST must be set to ${EXPECTED_AUTH_EMULATOR_HOST} when FINOPS_EMULATOR_ONLY=true.`
      );
    }
    if (authHost !== EXPECTED_AUTH_EMULATOR_HOST) {
      throw new Error(
        `FIREBASE_ADMIN_EMULATOR_HOST_INVALID: FIREBASE_AUTH_EMULATOR_HOST must be strictly ${EXPECTED_AUTH_EMULATOR_HOST} when FINOPS_EMULATOR_ONLY=true (received: ${authHost}).`
      );
    }

    const firestoreHost = env.FIRESTORE_EMULATOR_HOST?.trim() || "";
    if (!firestoreHost) {
      throw new Error(
        `FIREBASE_ADMIN_EMULATOR_HOST_MISSING: FIRESTORE_EMULATOR_HOST must be set to ${EXPECTED_FIRESTORE_EMULATOR_HOST} when FINOPS_EMULATOR_ONLY=true.`
      );
    }
    if (firestoreHost !== EXPECTED_FIRESTORE_EMULATOR_HOST) {
      throw new Error(
        `FIREBASE_ADMIN_EMULATOR_HOST_INVALID: FIRESTORE_EMULATOR_HOST must be strictly ${EXPECTED_FIRESTORE_EMULATOR_HOST} when FINOPS_EMULATOR_ONLY=true (received: ${firestoreHost}).`
      );
    }

    const explicitAdminProjectId = env.FIREBASE_ADMIN_PROJECT_ID?.trim() || "";
    const googleCloudProject = env.GOOGLE_CLOUD_PROJECT?.trim() || "";
    const emulatorProjectId = explicitAdminProjectId || googleCloudProject;

    if (!emulatorProjectId) {
      throw new Error(
        `FIREBASE_ADMIN_EMULATOR_PROJECT_REQUIRED: Explicit non-production FIREBASE_ADMIN_PROJECT_ID (not "${DEFAULT_PROJECT_ID}") is required when FINOPS_EMULATOR_ONLY=true.`
      );
    }
    if (emulatorProjectId === DEFAULT_PROJECT_ID) {
      throw new Error(
        `FIREBASE_ADMIN_EMULATOR_PRODUCTION_PROJECT_FORBIDDEN: Production project "${DEFAULT_PROJECT_ID}" is forbidden when FINOPS_EMULATOR_ONLY=true.`
      );
    }

    return {
      projectId: emulatorProjectId,
      firestoreDatabaseId,
      runtime: "local",
      credentialSource: "emulator_only",
      options: {
        projectId: emulatorProjectId,
        credential: new EmulatorOnlyCredential()
      }
    };
  }

  let targetProjectId: string;
  let firestoreDatabaseId: string;

  if (isVercelPreview) {
    // Strict fail-closed Preview isolation: NEVER read or fall back to firebase-applet-config.json (Production)
    const previewProjectId = env.FIREBASE_ADMIN_PROJECT_ID?.trim() || "";
    const previewDatabaseId = env.FIREBASE_ADMIN_DATABASE_ID?.trim() || "";

    if (!previewProjectId) {
      throw new Error(
        `FIREBASE_ADMIN_PREVIEW_CONFIG_MISSING: Explicit FIREBASE_ADMIN_PROJECT_ID="${EXPECTED_PREVIEW_PROJECT_ID}" is required when VERCEL_ENV=preview.`
      );
    }
    if (previewProjectId === DEFAULT_PROJECT_ID) {
      throw new Error(
        `FIREBASE_ADMIN_PREVIEW_PRODUCTION_FORBIDDEN: Production project "${DEFAULT_PROJECT_ID}" is forbidden when VERCEL_ENV=preview.`
      );
    }
    if (previewProjectId !== EXPECTED_PREVIEW_PROJECT_ID) {
      throw new Error(
        `FIREBASE_ADMIN_PREVIEW_PROJECT_INVALID: FIREBASE_ADMIN_PROJECT_ID must be strictly "${EXPECTED_PREVIEW_PROJECT_ID}" when VERCEL_ENV=preview (received: ${previewProjectId}).`
      );
    }

    if (!previewDatabaseId) {
      throw new Error(
        `FIREBASE_ADMIN_PREVIEW_CONFIG_MISSING: Explicit FIREBASE_ADMIN_DATABASE_ID="${EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID}" is required when VERCEL_ENV=preview.`
      );
    }
    if (
      previewDatabaseId === "(default)" ||
      previewDatabaseId === "YOUR_FIRESTORE_DATABASE_ID"
    ) {
      throw new Error(
        `FIREBASE_ADMIN_PREVIEW_DATABASE_INVALID: Default or placeholder Firestore database ID is forbidden when VERCEL_ENV=preview.`
      );
    }
    if (previewDatabaseId === DEFAULT_FIRESTORE_DATABASE_ID) {
      throw new Error(
        `FIREBASE_ADMIN_PREVIEW_PRODUCTION_FORBIDDEN: Production Firestore database ID is forbidden when VERCEL_ENV=preview.`
      );
    }
    if (previewDatabaseId !== EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID) {
      throw new Error(
        `FIREBASE_ADMIN_PREVIEW_DATABASE_INVALID: FIREBASE_ADMIN_DATABASE_ID must be strictly "${EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID}" when VERCEL_ENV=preview (received: ${previewDatabaseId}).`
      );
    }

    targetProjectId = previewProjectId;
    firestoreDatabaseId = previewDatabaseId;
  } else {
    const firebaseConfig = readFirebaseAppletConfig();
    firestoreDatabaseId =
      firebaseConfig.firestoreDatabaseId || DEFAULT_FIRESTORE_DATABASE_ID;
    targetProjectId =
      firebaseConfig.projectId || env.GOOGLE_CLOUD_PROJECT || DEFAULT_PROJECT_ID;

    const explicitAdminProjectId = env.FIREBASE_ADMIN_PROJECT_ID?.trim();
    if (explicitAdminProjectId && explicitAdminProjectId !== targetProjectId) {
      throw new Error(
        `FIREBASE_ADMIN_PROJECT_MISMATCH: Configured FIREBASE_ADMIN_PROJECT_ID (${explicitAdminProjectId}) does not match target Firebase project (${targetProjectId}).`
      );
    }
  }

  const runtime: "cloud_run" | "vercel" | "local" = isCloudRun
    ? "cloud_run"
    : isVercel
    ? "vercel"
    : "local";

  const options: AppOptions = {
    projectId: targetProjectId
  };

  // 0. Cloud Run: strictly enforce Application Default Credentials (ADC)
  if (isCloudRun) {
    try {
      options.credential = applicationDefault();
    } catch {
      throw new Error(
        `ADC_INITIALIZATION_FAILED: Cloud Run runtime failed to load Application Default Credentials for project ${targetProjectId}.`
      );
    }
    return {
      projectId: targetProjectId,
      firestoreDatabaseId,
      runtime,
      credentialSource: "cloud_run_adc",
      options
    };
  }

  // 1. Passwordless Vercel OIDC / Google Workload Identity Federation (strictly Vercel runtimes only)
  const wifEnv = inspectVercelWifEnv(env);
  if (isVercel && wifEnv.complete && wifEnv.params) {
    if (
      isVercelPreview &&
      (wifEnv.params.projectNumber.trim() === PRODUCTION_PROJECT_NUMBER ||
        wifEnv.params.serviceAccountEmail
          .trim()
          .toLowerCase()
          .endsWith(PRODUCTION_SERVICE_ACCOUNT_DOMAIN))
    ) {
      throw new Error(
        "FIREBASE_ADMIN_PREVIEW_PRODUCTION_FORBIDDEN: Production GCP project number or service account is forbidden in Vercel WIF Preview mode."
      );
    }
    const { summary, externalAccountConfig } = buildVercelWifExternalAccountConfig(
      wifEnv.params,
      resolveOptions?.oidcTokenSupplier
    );
    const authClient = new GrpcCompatibleWifAuthClient(externalAccountConfig);
    options.credential = new VercelWifCredential(authClient);
    return {
      projectId: targetProjectId,
      firestoreDatabaseId,
      runtime,
      credentialSource: "vercel_wif",
      options,
      wifConfig: summary,
      wifAuthClient: authClient
    };
  }

  // 2. Explicit split environment variables (legacy / local static credential path)
  const rawClientEmail = env.FIREBASE_ADMIN_CLIENT_EMAIL?.trim();
  const rawPrivateKey = env.FIREBASE_ADMIN_PRIVATE_KEY;
  if (rawClientEmail || rawPrivateKey) {
    if (!rawClientEmail || !rawPrivateKey) {
      throw new Error(
        "FIREBASE_ADMIN_INCOMPLETE_ENV: Both FIREBASE_ADMIN_CLIENT_EMAIL and FIREBASE_ADMIN_PRIVATE_KEY must be configured together."
      );
    }
    const normalizedPrivateKey = normalizeAdminPrivateKey(rawPrivateKey);
    if (
      !normalizedPrivateKey.includes("-----BEGIN") ||
      !normalizedPrivateKey.includes("PRIVATE KEY-----")
    ) {
      throw new Error(
        "FIREBASE_ADMIN_INVALID_KEY_FORMAT: FIREBASE_ADMIN_PRIVATE_KEY does not appear to be a valid PEM private key."
      );
    }
    options.credential = cert({
      projectId: targetProjectId,
      clientEmail: rawClientEmail,
      privateKey: normalizedPrivateKey
    });
    return {
      projectId: targetProjectId,
      firestoreDatabaseId,
      runtime,
      credentialSource: "env_split_key",
      options
    };
  }

  // 3. GOOGLE_APPLICATION_CREDENTIALS file path (local / container dev)
  const envCredPath = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (envCredPath) {
    const resolvedPath = path.isAbsolute(envCredPath)
      ? envCredPath
      : path.resolve(process.cwd(), envCredPath);
    if (fs.existsSync(resolvedPath)) {
      try {
        const keyData = JSON.parse(fs.readFileSync(resolvedPath, "utf-8"));
        if (keyData.type === "service_account" && keyData.private_key) {
          if (keyData.project_id && keyData.project_id !== targetProjectId) {
            console.warn(
              `[Firebase Admin] Skipping GOOGLE_APPLICATION_CREDENTIALS file: project_id mismatch (${keyData.project_id} !== ${targetProjectId})`
            );
          } else {
            keyData.private_key = normalizeAdminPrivateKey(String(keyData.private_key));
            options.credential = cert(keyData);
            return {
              projectId: targetProjectId,
              firestoreDatabaseId,
              runtime,
              credentialSource: "google_application_credentials",
              options
            };
          }
        }
      } catch {
        console.warn(`[Firebase Admin] Failed reading GOOGLE_APPLICATION_CREDENTIALS file.`);
      }
    }
  }

  // 4. FIREBASE_SERVICE_ACCOUNT_KEY env var (raw JSON or base64 JSON)
  if (env.FIREBASE_SERVICE_ACCOUNT_KEY) {
    try {
      let raw = env.FIREBASE_SERVICE_ACCOUNT_KEY.trim();
      if (!raw.startsWith("{")) {
        raw = Buffer.from(raw, "base64").toString("utf-8");
      }
      const keyData = JSON.parse(raw);
      if (keyData.type === "service_account" && keyData.private_key) {
        if (keyData.project_id && keyData.project_id !== targetProjectId) {
          throw new Error(
            `FIREBASE_ADMIN_PROJECT_MISMATCH: Service account key project (${keyData.project_id}) does not match target project (${targetProjectId}).`
          );
        }
        keyData.private_key = normalizeAdminPrivateKey(String(keyData.private_key));
        options.credential = cert(keyData);
        return {
          projectId: targetProjectId,
          firestoreDatabaseId,
          runtime,
          credentialSource: "service_account_json_env",
          options
        };
      }
    } catch (err: any) {
      if (String(err?.message || "").startsWith("FIREBASE_ADMIN_PROJECT_MISMATCH")) {
        throw err;
      }
      if (isVercel) {
        throw new Error(
          "FIREBASE_ADMIN_INVALID_SERVICE_ACCOUNT_KEY: Failed to parse FIREBASE_SERVICE_ACCOUNT_KEY JSON or base64 payload."
        );
      }
      console.warn("[Firebase Admin] Failed parsing FIREBASE_SERVICE_ACCOUNT_KEY env var.");
    }
  }

  // 5. Fail fast on Vercel (or AI Studio without explicit credentials): never fall back implicitly
  if (isVercel) {
    if (wifEnv.anyProvided) {
      throw new Error(
        `FIREBASE_ADMIN_NOT_CONFIGURED: Incomplete Vercel WIF configuration. Missing: ${wifEnv.missing.join(", ")}.`
      );
    }
    throw new Error(
      "FIREBASE_ADMIN_NOT_CONFIGURED: Firebase Admin credentials are missing in Vercel runtime. Configure Vercel WIF (GCP_PROJECT_NUMBER, GCP_WORKLOAD_IDENTITY_POOL_ID, GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID, GCP_SERVICE_ACCOUNT_EMAIL) or set static fallback credentials."
    );
  }

  if (isAiStudio) {
    throw new Error(
      "FIREBASE_ADMIN_AI_STUDIO_NOT_CONFIGURED: Vercel WIF and implicit Production/Preview fallback are forbidden in Google AI Studio (ais-*). Configure explicit non-Vercel credentials or run with FINOPS_EMULATOR_ONLY=true."
    );
  }

  // 6. Local workspace service account files (local dev only)
  try {
    const candidates = [
      path.resolve(process.cwd(), "service-account-key.json"),
      ...fs
        .readdirSync(process.cwd())
        .filter(
          (f) =>
            f.endsWith(".json") &&
            (f.includes("firebase-adminsdk") || f.includes("service-account"))
        )
        .map((f) => path.resolve(process.cwd(), f))
    ];

    for (const keyPath of candidates) {
      if (fs.existsSync(keyPath)) {
        try {
          const keyData = JSON.parse(fs.readFileSync(keyPath, "utf-8"));
          if (keyData.type === "service_account" && keyData.private_key) {
            if (keyData.project_id && keyData.project_id !== targetProjectId) {
              console.warn(
                `[Firebase Admin] Skipping local key file ${path.basename(keyPath)}: project_id mismatch (${keyData.project_id} !== ${targetProjectId})`
              );
              continue;
            }
            keyData.private_key = normalizeAdminPrivateKey(String(keyData.private_key));
            options.credential = cert(keyData);
            return {
              projectId: targetProjectId,
              firestoreDatabaseId,
              runtime,
              credentialSource: "local_key_file",
              options
            };
          }
        } catch {
          console.warn(`[Firebase Admin] Could not parse local key file ${path.basename(keyPath)}.`);
        }
      }
    }
  } catch {
    // Directory scan skipped
  }

  // 7. Local fallback to Application Default Credentials (ADC)
  try {
    options.credential = applicationDefault();
  } catch (e: any) {
    console.warn("[Firebase Admin] ADC initialization warning:", e?.message || e);
  }

  return {
    projectId: targetProjectId,
    firestoreDatabaseId,
    runtime,
    credentialSource: "local_adc_fallback",
    options
  };
}

/**
 * Returns the initialized Firebase Admin App instance.
 */
export function getAdminApp(): App {
  if (getApps().length > 0) {
    if (
      process.env.FINOPS_EMULATOR_ONLY?.trim().toLowerCase() === "true" &&
      cachedResolvedConfig?.credentialSource !== "emulator_only"
    ) {
      throw new Error(
        "FIREBASE_ADMIN_EMULATOR_STATE_CONFLICT: Existing Firebase Admin app was not initialized in emulator_only mode."
      );
    }
    return getApp();
  }

  const resolved = resolveFirebaseAdminConfig(process.env);
  cachedResolvedConfig = resolved;
  adminApp = initializeApp(resolved.options);
  console.log(
    `[Firebase Admin] App initialized (${resolved.runtime}/${resolved.credentialSource}) for project: ${resolved.projectId}`
  );
  return adminApp;
}

/**
 * Returns the Firestore Admin instance bound exclusively to the target project and named database.
 * Uses dedicated @google-cloud/firestore with GoogleAuth + ExternalAccountClient when WIF is active
 * (because firebase-admin/firestore rejects custom Credential instances), and never falls back to (default).
 */
export function getAdminFirestore(): Firestore {
  const app = getAdminApp();
  const isPreviewEnv =
    process.env.VERCEL_ENV?.trim().toLowerCase() === "preview" &&
    process.env.FINOPS_EMULATOR_ONLY?.trim().toLowerCase() !== "true" &&
    !Boolean(process.env.K_SERVICE);
  const dbId = isPreviewEnv
    ? cachedResolvedConfig?.firestoreDatabaseId || ""
    : cachedResolvedConfig?.firestoreDatabaseId ||
      readFirebaseAppletConfig().firestoreDatabaseId ||
      DEFAULT_FIRESTORE_DATABASE_ID;

  if (isPreviewEnv) {
    if (cachedResolvedConfig?.projectId !== EXPECTED_PREVIEW_PROJECT_ID) {
      throw new Error(
        `FIREBASE_ADMIN_PREVIEW_PROJECT_INVALID: Active Admin app must target "${EXPECTED_PREVIEW_PROJECT_ID}" in Preview mode.`
      );
    }
    if (dbId !== EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID) {
      throw new Error(
        `FIREBASE_ADMIN_PREVIEW_DATABASE_INVALID: Active Firestore database must be "${EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID}" in Preview mode.`
      );
    }
  }

  if (!dbId || dbId === "YOUR_FIRESTORE_DATABASE_ID" || dbId === "(default)") {
    throw new Error(
      "FIRESTORE_DATABASE_ID_REQUIRED: Explicit named Firestore database ID is missing or invalid; refusing fallback to (default)."
    );
  }

  if (
    process.env.FINOPS_EMULATOR_ONLY?.trim().toLowerCase() === "true" ||
    cachedResolvedConfig?.credentialSource === "emulator_only"
  ) {
    if (cachedResolvedConfig?.credentialSource !== "emulator_only") {
      throw new Error(
        "FIREBASE_ADMIN_EMULATOR_STATE_CONFLICT: Firestore requested in emulator mode without emulator_only initialization."
      );
    }
    if (process.env.FIRESTORE_EMULATOR_HOST?.trim() !== EXPECTED_FIRESTORE_EMULATOR_HOST) {
      throw new Error(
        `FIREBASE_ADMIN_EMULATOR_HOST_INVALID: FIRESTORE_EMULATOR_HOST must remain ${EXPECTED_FIRESTORE_EMULATOR_HOST} in emulator_only mode.`
      );
    }
    if (!cachedEmulatorFirestore) {
      cachedEmulatorFirestore = new CloudFirestore({
        projectId: cachedResolvedConfig.projectId,
        databaseId: dbId,
        host: EXPECTED_FIRESTORE_EMULATOR_HOST,
        ssl: false
      }) as unknown as Firestore;
    }
    return cachedEmulatorFirestore;
  }

  if (cachedResolvedConfig?.credentialSource === "vercel_wif" && cachedResolvedConfig.wifAuthClient) {
    if (!cachedWifFirestore) {
      const grpcAuthClient = cachedResolvedConfig.wifAuthClient;
      const googleAuth = new GoogleAuth({
        projectId: cachedResolvedConfig.projectId,
        authClient: grpcAuthClient as unknown as BaseExternalAccountClient,
        scopes: VERCEL_WIF_OAUTH_SCOPES
      });
      cachedWifFirestore = new CloudFirestore({
        projectId: cachedResolvedConfig.projectId,
        databaseId: dbId,
        auth: googleAuth,
        authClient: grpcAuthClient
      }) as unknown as Firestore;
    }
    return cachedWifFirestore;
  }

  return getAdminSdkFirestore(app, dbId);
}

/**
 * Returns the Auth Admin instance.
 */
export function getAdminAuth(): Auth {
  const app = getAdminApp();
  if (
    process.env.FINOPS_EMULATOR_ONLY?.trim().toLowerCase() === "true" ||
    cachedResolvedConfig?.credentialSource === "emulator_only"
  ) {
    if (cachedResolvedConfig?.credentialSource !== "emulator_only") {
      throw new Error(
        "FIREBASE_ADMIN_EMULATOR_STATE_CONFLICT: Auth requested in emulator mode without emulator_only initialization."
      );
    }
    if (process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim() !== EXPECTED_AUTH_EMULATOR_HOST) {
      throw new Error(
        `FIREBASE_ADMIN_EMULATOR_HOST_INVALID: FIREBASE_AUTH_EMULATOR_HOST must remain ${EXPECTED_AUTH_EMULATOR_HOST} in emulator_only mode.`
      );
    }
  }
  return getAuth(app);
}

/**
 * Returns the Firebase Admin Storage default bucket for server-controlled binary operations (KYC).
 */
export function getAdminStorageBucket() {
  const app = getAdminApp();
  const firebaseConfig = readFirebaseAppletConfig();
  const projectId = cachedResolvedConfig?.projectId || firebaseConfig.projectId || DEFAULT_PROJECT_ID;
  const bucketName =
    process.env.FIREBASE_STORAGE_BUCKET?.trim() ||
    (firebaseConfig as any).storageBucket ||
    `${projectId}.appspot.com`;

  const isEmulatorOnly =
    process.env.FINOPS_EMULATOR_ONLY?.trim().toLowerCase() === "true" ||
    cachedResolvedConfig?.credentialSource === "emulator_only";
  const storageEmulatorHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST?.trim();

  if (isEmulatorOnly && storageEmulatorHost) {
    const baseUrl = storageEmulatorHost.startsWith("http")
      ? storageEmulatorHost
      : `http://${storageEmulatorHost}`;
    return {
      file: (objectPath: string) => ({
        save: async (buffer: Buffer, options?: { contentType?: string }) => {
          const uploadUrl = `${baseUrl}/upload/storage/v1/b/${encodeURIComponent(bucketName)}/o?uploadType=media&name=${encodeURIComponent(objectPath)}`;
          const res = await fetch(uploadUrl, {
            method: "POST",
            headers: {
              "Content-Type": options?.contentType || "application/octet-stream",
            },
            body: new Uint8Array(buffer),
          });
          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            throw new Error(`STORAGE_EMULATOR_UPLOAD_FAILED (${res.status}): ${errText}`);
          }
        },
        download: async (): Promise<[Buffer]> => {
          const downloadUrl = `${baseUrl}/storage/v1/b/${encodeURIComponent(bucketName)}/o/${encodeURIComponent(objectPath)}?alt=media`;
          const res = await fetch(downloadUrl, { method: "GET" });
          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            throw new Error(`STORAGE_EMULATOR_DOWNLOAD_FAILED (${res.status}): ${errText}`);
          }
          const arr = await res.arrayBuffer();
          return [Buffer.from(arr)];
        },
      }),
    };
  }

  return getStorage(app).bucket(bucketName);
}

export interface StorageAvailabilityResult {
  available: boolean;
  reason?: string;
  checkedAt: string;
  source: "emulator" | "bucket_exists_probe" | "fail_closed_error";
}

const STORAGE_AVAILABILITY_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedStorageAvailability: { result: StorageAvailabilityResult; expiresAtMs: number } | null = null;

/**
 * Clears the cached Storage availability probe (e.g. after an unexpected runtime Storage failure).
 */
export function invalidateStorageAvailabilityCache(): void {
  cachedStorageAvailability = null;
}

/**
 * Performs a fail-closed, cached check of whether Firebase Storage is actually provisioned and reachable.
 * Never treats env vars, SDK config strings, or bucket names alone as proof of availability.
 */
export async function checkAdminStorageAvailability(forceRefresh = false): Promise<StorageAvailabilityResult> {
  const nowMs = Date.now();
  if (!forceRefresh && cachedStorageAvailability && nowMs < cachedStorageAvailability.expiresAtMs) {
    return cachedStorageAvailability.result;
  }

  const checkedAt = new Date(nowMs).toISOString();
  try {
    const app = getAdminApp();
    const firebaseConfig = readFirebaseAppletConfig();
    const projectId = cachedResolvedConfig?.projectId || firebaseConfig.projectId || DEFAULT_PROJECT_ID;
    const bucketName =
      process.env.FIREBASE_STORAGE_BUCKET?.trim() ||
      (firebaseConfig as any).storageBucket ||
      `${projectId}.appspot.com`;

    const isEmulatorOnly =
      process.env.FINOPS_EMULATOR_ONLY?.trim().toLowerCase() === "true" ||
      cachedResolvedConfig?.credentialSource === "emulator_only";
    const storageEmulatorHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST?.trim();

    if (isEmulatorOnly && storageEmulatorHost) {
      const baseUrl = storageEmulatorHost.startsWith("http")
        ? storageEmulatorHost
        : `http://${storageEmulatorHost}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      try {
        const res = await fetch(
          `${baseUrl}/storage/v1/b/${encodeURIComponent(bucketName)}/o?maxResults=1`,
          { method: "GET", signal: controller.signal }
        );
        const result: StorageAvailabilityResult = res.ok
          ? { available: true, checkedAt, source: "emulator" }
          : {
              available: false,
              reason: `STORAGE_EMULATOR_HTTP_${res.status}`,
              checkedAt,
              source: "fail_closed_error",
            };
        cachedStorageAvailability = { result, expiresAtMs: nowMs + STORAGE_AVAILABILITY_CACHE_TTL_MS };
        return result;
      } finally {
        clearTimeout(timeout);
      }
    }

    const bucket = getStorage(app).bucket(bucketName);
    const [exists] = await bucket.exists();
    const result: StorageAvailabilityResult = exists
      ? { available: true, checkedAt, source: "bucket_exists_probe" }
      : {
          available: false,
          reason: "FIREBASE_STORAGE_NOT_PROVISIONED",
          checkedAt,
          source: "fail_closed_error",
        };
    cachedStorageAvailability = { result, expiresAtMs: nowMs + STORAGE_AVAILABILITY_CACHE_TTL_MS };
    return result;
  } catch (err: any) {
    const result: StorageAvailabilityResult = {
      available: false,
      reason: err?.code ? `STORAGE_${String(err.code)}` : "FIREBASE_STORAGE_UNAVAILABLE",
      checkedAt,
      source: "fail_closed_error",
    };
    cachedStorageAvailability = { result, expiresAtMs: nowMs + STORAGE_AVAILABILITY_CACHE_TTL_MS };
    return result;
  }
}


