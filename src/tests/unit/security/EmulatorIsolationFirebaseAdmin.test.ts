import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  EmulatorOnlyCredential,
  EXPECTED_AUTH_EMULATOR_HOST,
  EXPECTED_FIRESTORE_EMULATOR_HOST,
  getAdminApp,
  getAdminAuth,
  getAdminFirestore,
  resetFirebaseAdminStateForTests,
  resolveFirebaseAdminConfig
} from "../../../lib/firebaseAdmin";

const NAMED_DB_ID = "ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a";

describe("FINOPS P0 — Fail-Closed Firebase Emulator Isolation Suite", () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    delete process.env.FINOPS_EMULATOR_ONLY;
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    delete process.env.FIRESTORE_EMULATOR_HOST;
    delete process.env.FIREBASE_ADMIN_PROJECT_ID;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.K_SERVICE;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.GCP_PROJECT_NUMBER;
    delete process.env.GCP_WORKLOAD_IDENTITY_POOL_ID;
    delete process.env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID;
    delete process.env.GCP_SERVICE_ACCOUNT_EMAIL;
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

  it("1. Routes Admin Auth and Firestore strictly to 127.0.0.1 emulators with named database and zero cloud credentials", () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = EXPECTED_AUTH_EMULATOR_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = EXPECTED_FIRESTORE_EMULATOR_HOST;
    process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-finopsht-emulator";

    const resolved = resolveFirebaseAdminConfig(process.env);
    expect(resolved.credentialSource).toBe("emulator_only");
    expect(resolved.runtime).toBe("local");
    expect(resolved.projectId).toBe("demo-finopsht-emulator");
    expect(resolved.firestoreDatabaseId).toBe(NAMED_DB_ID);
    expect(resolved.options.credential).toBeInstanceOf(EmulatorOnlyCredential);
    expect(resolved.wifAuthClient).toBeUndefined();

    const app = getAdminApp();
    expect(app.options.projectId).toBe("demo-finopsht-emulator");
    expect(app.options.credential).toBeInstanceOf(EmulatorOnlyCredential);

    const db = getAdminFirestore() as any;
    expect(db.databaseId).toBe(NAMED_DB_ID);
    expect(db._projectId).toBe("demo-finopsht-emulator");
    expect(db._settings.servicePath).toBe("127.0.0.1");
    expect(db._settings.port).toBe(8088);
    expect(db._settings.ssl).toBe(false);

    const auth = getAdminAuth() as any;
    expect(auth.app.options.projectId).toBe("demo-finopsht-emulator");
    expect(auth.app.options.credential).toBeInstanceOf(EmulatorOnlyCredential);
    expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toBe("127.0.0.1:9099");
  });

  it("2. Rejects initialization when FIREBASE_AUTH_EMULATOR_HOST is missing", () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIRESTORE_EMULATOR_HOST = EXPECTED_FIRESTORE_EMULATOR_HOST;
    process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-finopsht-emulator";

    expect(() => resolveFirebaseAdminConfig(process.env)).toThrow(
      /FIREBASE_ADMIN_EMULATOR_HOST_MISSING.*FIREBASE_AUTH_EMULATOR_HOST/
    );
    expect(() => getAdminAuth()).toThrow(/FIREBASE_ADMIN_EMULATOR_HOST_MISSING/);
  });

  it("3. Rejects initialization when FIRESTORE_EMULATOR_HOST is missing", () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = EXPECTED_AUTH_EMULATOR_HOST;
    process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-finopsht-emulator";

    expect(() => resolveFirebaseAdminConfig(process.env)).toThrow(
      /FIREBASE_ADMIN_EMULATOR_HOST_MISSING.*FIRESTORE_EMULATOR_HOST/
    );
    expect(() => getAdminFirestore()).toThrow(/FIREBASE_ADMIN_EMULATOR_HOST_MISSING/);
  });

  it("4. Rejects remote or non-loopback Auth emulator host", () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = "identitytoolkit.googleapis.com:443";
    process.env.FIRESTORE_EMULATOR_HOST = EXPECTED_FIRESTORE_EMULATOR_HOST;
    process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-finopsht-emulator";

    expect(() => resolveFirebaseAdminConfig(process.env)).toThrow(
      /FIREBASE_ADMIN_EMULATOR_HOST_INVALID.*FIREBASE_AUTH_EMULATOR_HOST/
    );
  });

  it("5. Rejects remote or non-loopback Firestore emulator host", () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = EXPECTED_AUTH_EMULATOR_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = "firestore.googleapis.com:443";
    process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-finopsht-emulator";

    expect(() => resolveFirebaseAdminConfig(process.env)).toThrow(
      /FIREBASE_ADMIN_EMULATOR_HOST_INVALID.*FIRESTORE_EMULATOR_HOST/
    );
  });

  it("6. Rejects malformed or wrong-port emulator hosts (including localhost or http:// prefix)", () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-finopsht-emulator";

    process.env.FIREBASE_AUTH_EMULATOR_HOST = "http://127.0.0.1:9099";
    process.env.FIRESTORE_EMULATOR_HOST = EXPECTED_FIRESTORE_EMULATOR_HOST;
    expect(() => resolveFirebaseAdminConfig(process.env)).toThrow(
      /FIREBASE_ADMIN_EMULATOR_HOST_INVALID/
    );

    process.env.FIREBASE_AUTH_EMULATOR_HOST = EXPECTED_AUTH_EMULATOR_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = "localhost:8088";
    expect(() => resolveFirebaseAdminConfig(process.env)).toThrow(
      /FIREBASE_ADMIN_EMULATOR_HOST_INVALID/
    );
  });

  it("7. Rejects Production project 'finopsht' and refuses fallback to firebase-applet-config.json", () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = EXPECTED_AUTH_EMULATOR_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = EXPECTED_FIRESTORE_EMULATOR_HOST;

    // Missing explicit project ID must NOT fall back to finopsht
    expect(() => resolveFirebaseAdminConfig(process.env)).toThrow(
      /FIREBASE_ADMIN_EMULATOR_PROJECT_REQUIRED/
    );

    // Explicit finopsht must be rejected
    process.env.FIREBASE_ADMIN_PROJECT_ID = "finopsht";
    expect(() => resolveFirebaseAdminConfig(process.env)).toThrow(
      /FIREBASE_ADMIN_EMULATOR_PRODUCTION_PROJECT_FORBIDDEN/
    );

    delete process.env.FIREBASE_ADMIN_PROJECT_ID;
    process.env.GOOGLE_CLOUD_PROJECT = "finopsht";
    expect(() => resolveFirebaseAdminConfig(process.env)).toThrow(
      /FIREBASE_ADMIN_EMULATOR_PRODUCTION_PROJECT_FORBIDDEN/
    );
  });

  it("8. Blocks all cloud credential paths (Cloud Run ADC, Vercel WIF, static keys) when FINOPS_EMULATOR_ONLY=true", () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = EXPECTED_AUTH_EMULATOR_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = EXPECTED_FIRESTORE_EMULATOR_HOST;
    process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-finopsht-emulator";

    // Inject cloud/WIF/ADC env vars simultaneously
    process.env.K_SERVICE = "finops-prod";
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    process.env.GCP_PROJECT_NUMBER = "231531725507";
    process.env.GCP_WORKLOAD_IDENTITY_POOL_ID = "vercel-finops";
    process.env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID = "vercel-finops";
    process.env.GCP_SERVICE_ACCOUNT_EMAIL = "finops-backend-sa@finopsht.iam.gserviceaccount.com";
    process.env.FIREBASE_ADMIN_CLIENT_EMAIL = "sa@finopsht.iam.gserviceaccount.com";
    process.env.FIREBASE_ADMIN_PRIVATE_KEY = "invalid-would-throw-if-evaluated";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/nonexistent-sa.json";

    const resolved = resolveFirebaseAdminConfig(process.env);
    expect(resolved.credentialSource).toBe("emulator_only");
    expect(resolved.options.credential).toBeInstanceOf(EmulatorOnlyCredential);
    expect(resolved.wifAuthClient).toBeUndefined();

    // And if an emulator host is later cleared at runtime, getAdminFirestore/getAdminAuth fail-closed
    getAdminApp();
    delete process.env.FIRESTORE_EMULATOR_HOST;
    expect(() => getAdminFirestore()).toThrow(/FIREBASE_ADMIN_EMULATOR_HOST_INVALID/);
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    expect(() => getAdminAuth()).toThrow(/FIREBASE_ADMIN_EMULATOR_HOST_INVALID/);
  });
});
