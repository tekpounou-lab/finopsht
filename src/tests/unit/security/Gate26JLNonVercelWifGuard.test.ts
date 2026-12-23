import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID,
  EXPECTED_PREVIEW_PROJECT_ID,
  resetFirebaseAdminStateForTests,
  resolveFirebaseAdminConfig,
  VercelWifCredential
} from "../../../lib/firebaseAdmin";

const PROD_WIF_VARS = {
  GCP_PROJECT_NUMBER: "231531725507",
  GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel-finops",
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "vercel-finops",
  GCP_SERVICE_ACCOUNT_EMAIL: "finops-backend-sa@finopsht.iam.gserviceaccount.com"
};

const PREVIEW_WIF_VARS = {
  GCP_PROJECT_NUMBER: "293109369045",
  GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel-finops-preview",
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "vercel-finops-preview",
  GCP_SERVICE_ACCOUNT_EMAIL: "finops-preview-sa@finopsht-preview.iam.gserviceaccount.com",
  FIREBASE_ADMIN_PROJECT_ID: EXPECTED_PREVIEW_PROJECT_ID,
  FIREBASE_ADMIN_DATABASE_ID: EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID
};

describe("Gate 26J-L — Restrict vercel_wif strictly to Vercel runtimes", () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env = { ...originalEnv };
    for (const k of [
      "K_SERVICE",
      "VERCEL",
      "VERCEL_ENV",
      "VERCEL_OIDC_TOKEN",
      "FINOPS_EMULATOR_ONLY",
      "FIREBASE_AUTH_EMULATOR_HOST",
      "FIRESTORE_EMULATOR_HOST",
      "GOOGLE_CLOUD_PROJECT",
      "GCP_PROJECT_NUMBER",
      "GCP_WORKLOAD_IDENTITY_POOL_ID",
      "GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID",
      "GCP_SERVICE_ACCOUNT_EMAIL",
      "FIREBASE_ADMIN_PROJECT_ID",
      "FIREBASE_ADMIN_DATABASE_ID",
      "FIREBASE_ADMIN_CLIENT_EMAIL",
      "FIREBASE_ADMIN_PRIVATE_KEY",
      "FIREBASE_SERVICE_ACCOUNT_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS"
    ]) {
      delete process.env[k];
    }
    await resetFirebaseAdminStateForTests();
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    await resetFirebaseAdminStateForTests();
  });

  it("1. Vercel Production + complete WIF selects vercel_wif targeting finopsht", () => {
    const res = resolveFirebaseAdminConfig({
      VERCEL: "1",
      VERCEL_ENV: "production",
      FIREBASE_ADMIN_PROJECT_ID: "finopsht",
      ...PROD_WIF_VARS
    } as NodeJS.ProcessEnv);

    expect(res.runtime).toBe("vercel");
    expect(res.credentialSource).toBe("vercel_wif");
    expect(res.projectId).toBe("finopsht");
    expect(res.options.credential).toBeInstanceOf(VercelWifCredential);
  });

  it("2. Vercel Preview + complete WIF selects vercel_wif targeting finopsht-preview / finopsht-preview-db", () => {
    const res = resolveFirebaseAdminConfig({
      VERCEL: "1",
      VERCEL_ENV: "preview",
      ...PREVIEW_WIF_VARS
    } as NodeJS.ProcessEnv);

    expect(res.runtime).toBe("vercel");
    expect(res.credentialSource).toBe("vercel_wif");
    expect(res.projectId).toBe("finopsht-preview");
    expect(res.firestoreDatabaseId).toBe("finopsht-preview-db");
    expect(res.options.credential).toBeInstanceOf(VercelWifCredential);
  });

  it("3. Vercel + incomplete WIF fails closed with FIREBASE_ADMIN_NOT_CONFIGURED", () => {
    expect(() =>
      resolveFirebaseAdminConfig({
        VERCEL: "1",
        VERCEL_ENV: "production",
        GCP_PROJECT_NUMBER: "231531725507",
        GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel-finops"
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_NOT_CONFIGURED.*Incomplete Vercel WIF/);
  });

  it("4. Google AI Studio (ais-*) + 4 residual GCP WIF vars NEVER selects vercel_wif and fails closed", () => {
    expect(() =>
      resolveFirebaseAdminConfig({
        K_SERVICE: "ais-dev-preview-service",
        FIREBASE_ADMIN_PROJECT_ID: "finopsht",
        ...PROD_WIF_VARS
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_AI_STUDIO_NOT_CONFIGURED/);
  });

  it("5. Google AI Studio (ais-*) + expired VERCEL_OIDC_TOKEN + leaked VERCEL=1 NEVER selects vercel_wif", () => {
    expect(() =>
      resolveFirebaseAdminConfig({
        K_SERVICE: "ais-pre-preview-service",
        VERCEL: "1",
        VERCEL_ENV: "production",
        VERCEL_OIDC_TOKEN: "expired.jwt.token",
        FIREBASE_ADMIN_PROJECT_ID: "finopsht",
        ...PROD_WIF_VARS
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_AI_STUDIO_NOT_CONFIGURED/);
  });

  it("6. Local Emulator mode stays strictly emulator_only even with residual WIF vars", () => {
    const res = resolveFirebaseAdminConfig({
      FINOPS_EMULATOR_ONLY: "true",
      FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
      FIRESTORE_EMULATOR_HOST: "127.0.0.1:8088",
      FIREBASE_ADMIN_PROJECT_ID: "demo-finops-g26jl",
      VERCEL_OIDC_TOKEN: "expired.jwt.token",
      ...PROD_WIF_VARS
    } as NodeJS.ProcessEnv);

    expect(res.runtime).toBe("local");
    expect(res.credentialSource).toBe("emulator_only");
    expect(res.projectId).toBe("demo-finops-g26jl");
  });

  it("7. Local dev (non-Vercel) + 4 residual GCP WIF vars + expired VERCEL_OIDC_TOKEN NEVER selects vercel_wif", () => {
    const res = resolveFirebaseAdminConfig({
      FIREBASE_ADMIN_PROJECT_ID: "finopsht",
      VERCEL_OIDC_TOKEN: "expired.jwt.token",
      ...PROD_WIF_VARS
    } as NodeJS.ProcessEnv);

    expect(res.runtime).toBe("local");
    expect(res.credentialSource).not.toBe("vercel_wif");
  });

  it("8. Google AI Studio without any credentials refuses implicit Production/Preview fallback", () => {
    expect(() =>
      resolveFirebaseAdminConfig({
        K_SERVICE: "ais-dev-no-creds"
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_AI_STUDIO_NOT_CONFIGURED/);
  });
});
