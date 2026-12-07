import { describe, it, expect, afterEach } from "vitest";
import { initializeApp, deleteApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import { initializeFirestore, memoryLocalCache } from "firebase/firestore";
import {
  connectClientEmulatorsOnce,
  EXPECTED_CLIENT_AUTH_EMULATOR_HOST,
  EXPECTED_CLIENT_EMULATOR_PROJECT_ID,
  EXPECTED_CLIENT_FIRESTORE_EMULATOR_HOST,
  resolveClientFirebaseConfig
} from "../../../lib/firebase";

const NAMED_DB_ID = "ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a";

describe("FINOPS P0 — Frontend Firebase Emulator Isolation Suite", () => {
  const createdApps: any[] = [];

  afterEach(async () => {
    await Promise.all(createdApps.map((a) => deleteApp(a).catch(() => undefined)));
    createdApps.length = 0;
  });

  it("1 & 2. Connects real Auth and Firestore client instances to 127.0.0.1 emulators and preserves named databaseId", () => {
    const resolved = resolveClientFirebaseConfig({
      VITE_FINOPS_EMULATOR_ONLY: "true",
      VITE_FIREBASE_PROJECT_ID: EXPECTED_CLIENT_EMULATOR_PROJECT_ID,
      VITE_FIREBASE_AUTH_EMULATOR_HOST: EXPECTED_CLIENT_AUTH_EMULATOR_HOST,
      VITE_FIRESTORE_EMULATOR_HOST: EXPECTED_CLIENT_FIRESTORE_EMULATOR_HOST
    });

    expect(resolved.emulatorOnly).toBe(true);
    expect(resolved.config.projectId).toBe("demo-finopsht-emulator");
    expect(resolved.config.authDomain).toBe("127.0.0.1");
    expect(resolved.config.firestoreDatabaseId).toBe(NAMED_DB_ID);

    const testApp = initializeApp(resolved.config, `emu_test_${Date.now()}`);
    createdApps.push(testApp);
    const testAuth = getAuth(testApp);
    const testDb = initializeFirestore(
      testApp,
      { localCache: memoryLocalCache() },
      resolved.config.firestoreDatabaseId
    );

    const first = connectClientEmulatorsOnce(testAuth, testDb, resolved);
    expect(first).toEqual({ authConnected: true, firestoreConnected: true });

    // Verify real SDK emulator wiring on Auth & Firestore instances
    expect((testAuth as any).config?.emulator?.url || (testAuth as any).emulatorConfig?.host).toBeDefined();
    expect((testAuth as any).emulatorConfig?.host).toBe("127.0.0.1");
    expect((testAuth as any).emulatorConfig?.port).toBe(9099);

    expect((testDb as any)._databaseId?.database).toBe(NAMED_DB_ID);
    expect((testDb as any)._databaseId?.projectId).toBe("demo-finopsht-emulator");
    expect((testDb as any)._settings?.host).toBe("127.0.0.1:8088");
    expect((testDb as any)._settings?.ssl).toBe(false);

    // 6. Repeated initialization must NOT double-connect
    const second = connectClientEmulatorsOnce(testAuth, testDb, resolved);
    expect(second).toEqual({ authConnected: false, firestoreConnected: false });
  });

  it("3. Rejects Production project 'finopsht' and non-emulator project IDs when VITE_FINOPS_EMULATOR_ONLY=true", () => {
    expect(() =>
      resolveClientFirebaseConfig({
        VITE_FINOPS_EMULATOR_ONLY: "true",
        VITE_FIREBASE_PROJECT_ID: "finopsht",
        VITE_FIREBASE_AUTH_EMULATOR_HOST: EXPECTED_CLIENT_AUTH_EMULATOR_HOST,
        VITE_FIRESTORE_EMULATOR_HOST: EXPECTED_CLIENT_FIRESTORE_EMULATOR_HOST
      })
    ).toThrow(/FIREBASE_CLIENT_EMULATOR_PROJECT_FORBIDDEN/);

    expect(() =>
      resolveClientFirebaseConfig({
        VITE_FINOPS_EMULATOR_ONLY: "true",
        VITE_FIREBASE_PROJECT_ID: "other-project",
        VITE_FIREBASE_AUTH_EMULATOR_HOST: EXPECTED_CLIENT_AUTH_EMULATOR_HOST,
        VITE_FIRESTORE_EMULATOR_HOST: EXPECTED_CLIENT_FIRESTORE_EMULATOR_HOST
      })
    ).toThrow(/FIREBASE_CLIENT_EMULATOR_PROJECT_FORBIDDEN/);
  });

  it("4. Rejects incomplete or invalid emulator configuration when VITE_FINOPS_EMULATOR_ONLY=true", () => {
    expect(() =>
      resolveClientFirebaseConfig({
        VITE_FINOPS_EMULATOR_ONLY: "true",
        VITE_FIREBASE_PROJECT_ID: "",
        VITE_FIREBASE_AUTH_EMULATOR_HOST: EXPECTED_CLIENT_AUTH_EMULATOR_HOST,
        VITE_FIRESTORE_EMULATOR_HOST: EXPECTED_CLIENT_FIRESTORE_EMULATOR_HOST
      })
    ).toThrow(/FIREBASE_CLIENT_EMULATOR_CONFIG_INVALID/);

    expect(() =>
      resolveClientFirebaseConfig({
        VITE_FINOPS_EMULATOR_ONLY: "true",
        VITE_FIREBASE_PROJECT_ID: EXPECTED_CLIENT_EMULATOR_PROJECT_ID,
        VITE_FIREBASE_AUTH_EMULATOR_HOST: "",
        VITE_FIRESTORE_EMULATOR_HOST: EXPECTED_CLIENT_FIRESTORE_EMULATOR_HOST
      })
    ).toThrow(/FIREBASE_CLIENT_EMULATOR_HOST_INVALID.*VITE_FIREBASE_AUTH_EMULATOR_HOST/);

    expect(() =>
      resolveClientFirebaseConfig({
        VITE_FINOPS_EMULATOR_ONLY: "true",
        VITE_FIREBASE_PROJECT_ID: EXPECTED_CLIENT_EMULATOR_PROJECT_ID,
        VITE_FIREBASE_AUTH_EMULATOR_HOST: EXPECTED_CLIENT_AUTH_EMULATOR_HOST,
        VITE_FIRESTORE_EMULATOR_HOST: "firestore.googleapis.com:443"
      })
    ).toThrow(/FIREBASE_CLIENT_EMULATOR_HOST_INVALID.*VITE_FIRESTORE_EMULATOR_HOST/);
  });

  it("5. Preserves exact Production config and does NOT connect emulators when VITE_FINOPS_EMULATOR_ONLY is not true", () => {
    const prodResolved = resolveClientFirebaseConfig({
      VITE_FINOPS_EMULATOR_ONLY: "false"
    });

    expect(prodResolved.emulatorOnly).toBe(false);
    expect(prodResolved.config.projectId).toBe("finopsht");
    expect(prodResolved.config.authDomain).toBe("finopsht.firebaseapp.com");
    expect(prodResolved.config.firestoreDatabaseId).toBe(NAMED_DB_ID);

    const testApp = initializeApp(prodResolved.config, `prod_cfg_test_${Date.now()}`);
    createdApps.push(testApp);
    const testAuth = getAuth(testApp);
    const testDb = initializeFirestore(
      testApp,
      { localCache: memoryLocalCache() },
      prodResolved.config.firestoreDatabaseId
    );

    const connected = connectClientEmulatorsOnce(testAuth, testDb, prodResolved);
    expect(connected).toEqual({ authConnected: false, firestoreConnected: false });
    expect((testAuth as any).emulatorConfig).toBeNull();
  });
});
