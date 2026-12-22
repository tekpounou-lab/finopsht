import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID,
  EXPECTED_PREVIEW_PROJECT_ID,
  getAdminApp,
  getAdminFirestore,
  resetFirebaseAdminStateForTests,
  resolveFirebaseAdminConfig,
  VercelWifCredential
} from "../../../lib/firebaseAdmin";

const PROD_PROJECT_ID = "finopsht";
const PROD_DB_ID = "ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a";

const PROD_WIF_ENV = {
  VERCEL: "1",
  VERCEL_ENV: "production",
  GCP_PROJECT_NUMBER: "231531725507",
  GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel-finops",
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "vercel-finops",
  GCP_SERVICE_ACCOUNT_EMAIL: "finops-backend-sa@finopsht.iam.gserviceaccount.com",
  FIREBASE_ADMIN_PROJECT_ID: PROD_PROJECT_ID
};

const PREVIEW_WIF_ENV = {
  VERCEL: "1",
  VERCEL_ENV: "preview",
  GCP_PROJECT_NUMBER: "293109369045",
  GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel-finops-preview",
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "vercel-finops-preview",
  GCP_SERVICE_ACCOUNT_EMAIL: "finops-preview-sa@finopsht-preview.iam.gserviceaccount.com",
  FIREBASE_ADMIN_PROJECT_ID: EXPECTED_PREVIEW_PROJECT_ID,
  FIREBASE_ADMIN_DATABASE_ID: EXPECTED_PREVIEW_FIRESTORE_DATABASE_ID
};

describe("Gate 26Q-C — Fail-closed Firebase Admin Preview Isolation", () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env = { ...originalEnv };
    delete process.env.K_SERVICE;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.FINOPS_EMULATOR_ONLY;
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    delete process.env.FIRESTORE_EMULATOR_HOST;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GCP_PROJECT_NUMBER;
    delete process.env.GCP_WORKLOAD_IDENTITY_POOL_ID;
    delete process.env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID;
    delete process.env.GCP_SERVICE_ACCOUNT_EMAIL;
    delete process.env.FIREBASE_ADMIN_PROJECT_ID;
    delete process.env.FIREBASE_ADMIN_DATABASE_ID;
    delete process.env.FIREBASE_ADMIN_CLIENT_EMAIL;
    delete process.env.FIREBASE_ADMIN_PRIVATE_KEY;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    await resetFirebaseAdminStateForTests();
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    await resetFirebaseAdminStateForTests();
  });

  it("1. Production keeps exact existing project, database, and WIF configuration", () => {
    const res = resolveFirebaseAdminConfig(PROD_WIF_ENV as NodeJS.ProcessEnv);
    expect(res.runtime).toBe("vercel");
    expect(res.credentialSource).toBe("vercel_wif");
    expect(res.projectId).toBe(PROD_PROJECT_ID);
    expect(res.firestoreDatabaseId).toBe(PROD_DB_ID);
    expect(res.options.credential).toBeInstanceOf(VercelWifCredential);
    expect(res.wifConfig?.audience).toBe(
      "//iam.googleapis.com/projects/231531725507/locations/global/workloadIdentityPools/vercel-finops/providers/vercel-finops"
    );
  });

  it("2. Preview targets exclusively finopsht-preview and finopsht-preview-db with dedicated WIF", () => {
    const res = resolveFirebaseAdminConfig(PREVIEW_WIF_ENV as NodeJS.ProcessEnv);
    expect(res.runtime).toBe("vercel");
    expect(res.credentialSource).toBe("vercel_wif");
    expect(res.projectId).toBe("finopsht-preview");
    expect(res.firestoreDatabaseId).toBe("finopsht-preview-db");
    expect(res.options.credential).toBeInstanceOf(VercelWifCredential);
    expect(res.wifConfig?.serviceAccountEmail).toBe(
      "finops-preview-sa@finopsht-preview.iam.gserviceaccount.com"
    );
    expect(res.wifConfig?.audience).toBe(
      "//iam.googleapis.com/projects/293109369045/locations/global/workloadIdentityPools/vercel-finops-preview/providers/vercel-finops-preview"
    );

    Object.assign(process.env, PREVIEW_WIF_ENV);
    const app = getAdminApp();
    expect(app.options.projectId).toBe("finopsht-preview");
    const db = getAdminFirestore() as any;
    expect(db).toBeDefined();
    expect(db.databaseId).toBe("finopsht-preview-db");
  });

  it("3. Preview refuses FIREBASE_ADMIN_PROJECT_ID=finopsht (Production)", () => {
    expect(() =>
      resolveFirebaseAdminConfig({
        ...PREVIEW_WIF_ENV,
        FIREBASE_ADMIN_PROJECT_ID: PROD_PROJECT_ID
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_PRODUCTION_FORBIDDEN/);
  });

  it("4. Preview refuses incorrect Database ID (including Production DB ID and typo variants)", () => {
    expect(() =>
      resolveFirebaseAdminConfig({
        ...PREVIEW_WIF_ENV,
        FIREBASE_ADMIN_DATABASE_ID: PROD_DB_ID
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_PRODUCTION_FORBIDDEN/);

    expect(() =>
      resolveFirebaseAdminConfig({
        ...PREVIEW_WIF_ENV,
        FIREBASE_ADMIN_DATABASE_ID: "finops-preview-db"
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_DATABASE_INVALID/);

    expect(() =>
      resolveFirebaseAdminConfig({
        ...PREVIEW_WIF_ENV,
        FIREBASE_ADMIN_PROJECT_ID: "other-project"
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_PROJECT_INVALID/);
  });

  it("5. Preview refuses missing FIREBASE_ADMIN_PROJECT_ID or FIREBASE_ADMIN_DATABASE_ID (no applet fallback)", () => {
    const missingProject = { ...PREVIEW_WIF_ENV } as Record<string, string | undefined>;
    delete missingProject.FIREBASE_ADMIN_PROJECT_ID;
    expect(() =>
      resolveFirebaseAdminConfig(missingProject as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_CONFIG_MISSING.*FIREBASE_ADMIN_PROJECT_ID/);

    const missingDb = { ...PREVIEW_WIF_ENV } as Record<string, string | undefined>;
    delete missingDb.FIREBASE_ADMIN_DATABASE_ID;
    expect(() =>
      resolveFirebaseAdminConfig(missingDb as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_CONFIG_MISSING.*FIREBASE_ADMIN_DATABASE_ID/);
  });

  it("6. Preview refuses fallback to (default) or placeholder database ID", () => {
    expect(() =>
      resolveFirebaseAdminConfig({
        ...PREVIEW_WIF_ENV,
        FIREBASE_ADMIN_DATABASE_ID: "(default)"
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_DATABASE_INVALID/);

    expect(() =>
      resolveFirebaseAdminConfig({
        ...PREVIEW_WIF_ENV,
        FIREBASE_ADMIN_DATABASE_ID: "YOUR_FIRESTORE_DATABASE_ID"
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_DATABASE_INVALID/);
  });

  it("7. Preview refuses Production WIF project number or service account email", () => {
    expect(() =>
      resolveFirebaseAdminConfig({
        ...PREVIEW_WIF_ENV,
        GCP_PROJECT_NUMBER: "231531725507"
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_PRODUCTION_FORBIDDEN/);

    expect(() =>
      resolveFirebaseAdminConfig({
        ...PREVIEW_WIF_ENV,
        GCP_SERVICE_ACCOUNT_EMAIL: "finops-backend-sa@finopsht.iam.gserviceaccount.com"
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_PREVIEW_PRODUCTION_FORBIDDEN/);
  });

  it("8. Emulator-only mode remains strictly preserved even if VERCEL_ENV=preview is present", () => {
    const res = resolveFirebaseAdminConfig({
      FINOPS_EMULATOR_ONLY: "true",
      VERCEL_ENV: "preview",
      FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
      FIRESTORE_EMULATOR_HOST: "127.0.0.1:8088",
      FIREBASE_ADMIN_PROJECT_ID: "demo-finops-emulator"
    } as NodeJS.ProcessEnv);

    expect(res.runtime).toBe("local");
    expect(res.credentialSource).toBe("emulator_only");
    expect(res.projectId).toBe("demo-finops-emulator");
  });

  it("9. Cloud Run ADC mode remains strictly preserved", () => {
    const res = resolveFirebaseAdminConfig({
      K_SERVICE: "finops-erp-service",
      NODE_ENV: "production"
    } as NodeJS.ProcessEnv);

    expect(res.runtime).toBe("cloud_run");
    expect(res.credentialSource).toBe("cloud_run_adc");
    expect(res.projectId).toBe(PROD_PROJECT_ID);
    expect(res.firestoreDatabaseId).toBe(PROD_DB_ID);
  });

  it("10. Production WIF fails closed on incomplete config without regression", () => {
    expect(() =>
      resolveFirebaseAdminConfig({
        VERCEL: "1",
        VERCEL_ENV: "production",
        GCP_PROJECT_NUMBER: "231531725507",
        GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel-finops"
      } as NodeJS.ProcessEnv)
    ).toThrowError(/FIREBASE_ADMIN_NOT_CONFIGURED.*Incomplete Vercel WIF/);
  });
});
