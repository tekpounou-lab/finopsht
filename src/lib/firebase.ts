import { initializeApp, getApps, getApp } from "firebase/app";
import {
  getAuth,
  connectAuthEmulator,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  browserSessionPersistence,
  setPersistence,
  Auth
} from "firebase/auth";
import {
  initializeFirestore,
  connectFirestoreEmulator,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  doc,
  collection,
  writeBatch,
  serverTimestamp,
  setLogLevel,
  Firestore
} from "firebase/firestore";
import { getFunctions } from "firebase/functions";
import { getStorage } from "firebase/storage";
// import { getPerformance } from "firebase/performance";
import firebaseConfig from "../../firebase-applet-config.json";
import { LogSanitizer } from "../services/security/LogSanitizer";
import { logger } from "../services/observability/Logger";

export const EXPECTED_CLIENT_EMULATOR_PROJECT_ID = "demo-finopsht-emulator";
export const EXPECTED_CLIENT_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
export const EXPECTED_CLIENT_FIRESTORE_EMULATOR_HOST = "127.0.0.1:8088";

// Set Firestore log level to silent to prevent noisy backend timeout notices in sandboxed/iframe environments
try {
  setLogLevel("silent");
} catch {}

function readClientEnvValue(key: string, override?: Record<string, string | undefined>): string | undefined {
  if (override && key in override) {
    return override[key];
  }
  if (typeof process !== "undefined" && process.env && process.env[key] !== undefined) {
    return process.env[key];
  }
  if (typeof import.meta !== "undefined" && import.meta.env) {
    return (import.meta.env as Record<string, string | undefined>)[key];
  }
  return undefined;
}

export function resolveClientFirebaseConfig(envOverride?: Record<string, string | undefined>) {
  const emulatorOnly =
    String(readClientEnvValue("VITE_FINOPS_EMULATOR_ONLY", envOverride) || "")
      .trim()
      .toLowerCase() === "true";

  if (emulatorOnly) {
    const projectId = String(readClientEnvValue("VITE_FIREBASE_PROJECT_ID", envOverride) || "").trim();
    if (!projectId) {
      throw new Error(
        `FIREBASE_CLIENT_EMULATOR_CONFIG_INVALID: VITE_FIREBASE_PROJECT_ID must be set to ${EXPECTED_CLIENT_EMULATOR_PROJECT_ID} when VITE_FINOPS_EMULATOR_ONLY=true.`
      );
    }
    if (projectId === "finopsht" || projectId !== EXPECTED_CLIENT_EMULATOR_PROJECT_ID) {
      throw new Error(
        `FIREBASE_CLIENT_EMULATOR_PROJECT_FORBIDDEN: Project "${projectId}" is forbidden in emulator mode; expected "${EXPECTED_CLIENT_EMULATOR_PROJECT_ID}".`
      );
    }

    const authHost = String(readClientEnvValue("VITE_FIREBASE_AUTH_EMULATOR_HOST", envOverride) || "").trim();
    if (authHost !== EXPECTED_CLIENT_AUTH_EMULATOR_HOST) {
      throw new Error(
        `FIREBASE_CLIENT_EMULATOR_HOST_INVALID: VITE_FIREBASE_AUTH_EMULATOR_HOST must be ${EXPECTED_CLIENT_AUTH_EMULATOR_HOST} when VITE_FINOPS_EMULATOR_ONLY=true.`
      );
    }

    const firestoreHost = String(readClientEnvValue("VITE_FIRESTORE_EMULATOR_HOST", envOverride) || "").trim();
    if (firestoreHost !== EXPECTED_CLIENT_FIRESTORE_EMULATOR_HOST) {
      throw new Error(
        `FIREBASE_CLIENT_EMULATOR_HOST_INVALID: VITE_FIRESTORE_EMULATOR_HOST must be ${EXPECTED_CLIENT_FIRESTORE_EMULATOR_HOST} when VITE_FINOPS_EMULATOR_ONLY=true.`
      );
    }

    const databaseId =
      String(readClientEnvValue("VITE_FIREBASE_DATABASE_ID", envOverride) || "").trim() ||
      firebaseConfig.firestoreDatabaseId;

    return {
      emulatorOnly: true as const,
      authHost,
      firestoreHost,
      config: {
        projectId: EXPECTED_CLIENT_EMULATOR_PROJECT_ID,
        appId: String(readClientEnvValue("VITE_FIREBASE_APP_ID", envOverride) || "").trim() || "1:000000000000:web:emulator",
        apiKey: String(readClientEnvValue("VITE_FIREBASE_API_KEY", envOverride) || "").trim() || "demo-emulator-api-key",
        authDomain: "127.0.0.1",
        firestoreDatabaseId: databaseId,
        storageBucket: "",
        messagingSenderId: "",
        measurementId: ""
      }
    };
  }

  return {
    emulatorOnly: false as const,
    authHost: undefined,
    firestoreHost: undefined,
    config: {
      projectId: readClientEnvValue("VITE_FIREBASE_PROJECT_ID", envOverride) || firebaseConfig.projectId,
      appId: readClientEnvValue("VITE_FIREBASE_APP_ID", envOverride) || firebaseConfig.appId,
      apiKey: readClientEnvValue("VITE_FIREBASE_API_KEY", envOverride) || firebaseConfig.apiKey,
      authDomain: readClientEnvValue("VITE_FIREBASE_AUTH_DOMAIN", envOverride) || firebaseConfig.authDomain,
      firestoreDatabaseId: readClientEnvValue("VITE_FIREBASE_DATABASE_ID", envOverride) || firebaseConfig.firestoreDatabaseId,
      storageBucket: readClientEnvValue("VITE_FIREBASE_STORAGE_BUCKET", envOverride) || firebaseConfig.storageBucket,
      messagingSenderId: readClientEnvValue("VITE_FIREBASE_MESSAGING_SENDER_ID", envOverride) || firebaseConfig.messagingSenderId,
      measurementId:
        readClientEnvValue("VITE_GA_MEASUREMENT_ID", envOverride) ||
        readClientEnvValue("VITE_FIREBASE_MEASUREMENT_ID", envOverride) ||
        (firebaseConfig as any).measurementId ||
        ""
    }
  };
}

const connectedEmulatorState = {
  auth: new WeakSet<object>(),
  firestore: new WeakSet<object>()
};

export function connectClientEmulatorsOnce(
  authInstance: Auth,
  dbInstance: Firestore,
  resolved: ReturnType<typeof resolveClientFirebaseConfig>
): { authConnected: boolean; firestoreConnected: boolean } {
  if (!resolved.emulatorOnly) {
    return { authConnected: false, firestoreConnected: false };
  }

  let authConnected = false;
  let firestoreConnected = false;

  const alreadyHasAuthEmulator = Boolean((authInstance as any)?.emulatorConfig);
  if (!connectedEmulatorState.auth.has(authInstance) && !alreadyHasAuthEmulator) {
    connectAuthEmulator(authInstance, `http://${EXPECTED_CLIENT_AUTH_EMULATOR_HOST}`, {
      disableWarnings: true
    });
    connectedEmulatorState.auth.add(authInstance);
    authConnected = true;
  }

  if (!connectedEmulatorState.firestore.has(dbInstance)) {
    connectFirestoreEmulator(dbInstance, "127.0.0.1", 8088);
    connectedEmulatorState.firestore.add(dbInstance);
    firestoreConnected = true;
  }

  return { authConnected, firestoreConnected };
}

const resolvedClientFirebase = resolveClientFirebaseConfig();
const effectiveConfig = resolvedClientFirebase.config;

// Initialize Firebase App
export const app = getApps().length > 0 ? getApp() : initializeApp(effectiveConfig);
export const auth = getAuth(app);

// Use session persistence across domains in browser environment
if (typeof window !== "undefined") {
  setPersistence(auth, browserSessionPersistence).catch(() => {});
}

// Initialize Firestore explicitly specifying the custom databaseId and persistent cache
let cacheStrategy;
try {
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem('__storage_test__', 'test');
    window.localStorage.removeItem('__storage_test__');
    cacheStrategy = persistentLocalCache({ tabManager: persistentMultipleTabManager() });
  } else {
    cacheStrategy = memoryLocalCache();
  }
} catch (e) {
  cacheStrategy = memoryLocalCache();
}

export const db = initializeFirestore(
  app,
  {
    localCache: cacheStrategy,
    ignoreUndefinedProperties: true,
    experimentalAutoDetectLongPolling: true,
  },
  effectiveConfig.firestoreDatabaseId
);

connectClientEmulatorsOnce(auth, db, resolvedClientFirebase);

// Explicitly export serverTimestamp for SSOT consistency
export { serverTimestamp };

export const functions = getFunctions(app);
export const storage = getStorage(app);

// Guard Firebase Performance Monitoring against unsupported/local domains
export const perf = null;

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account'
});

export const loginWithGooglePopup = async () => {
  try {
    return await signInWithPopup(auth, googleProvider);
  } catch (error: any) {
    if (error.code === 'auth/unauthorized-domain') {
       throw error;
    }
    if (error.code === 'auth/cancelled-popup-request' || error.code === 'auth/popup-closed-by-user') {
       throw error;
    }
    if (error.code === 'auth/popup-blocked' || error.message.includes('COOP')) {
      logger.warn('Popup blocked, falling back to redirect...');
      return await signInWithRedirect(auth, googleProvider);
    }
    throw error;
  }
};

export const handleRedirectResult = async () => {
  try {
    return await getRedirectResult(auth);
  } catch (error) {
    logger.error("Redirect auth error:", error);
    throw error;
  }
};

// Explicit ABAC/Zero-Trust Error Handlers compliance definitions
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  }
}

export function logFirestoreError(error: unknown, operationType: OperationType, path: string | null): FirestoreErrorInfo {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: LogSanitizer.maskUid(auth.currentUser?.uid),
      email: LogSanitizer.maskEmail(auth.currentUser?.email),
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: LogSanitizer.maskBusinessId(auth.currentUser?.tenantId),
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: LogSanitizer.maskEmail(provider.email),
      })) || []
    },
    operationType,
    path: path ? LogSanitizer.sanitizeString(path) : null
  };
  logger.warn('[Firestore Listener Issue]', errInfo);
  return errInfo;
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const rawMsg = error instanceof Error ? error.message : String(error);
  const isQuota =
    rawMsg.includes("Quota limit exceeded") ||
    rawMsg.includes("RESOURCE_EXHAUSTED") ||
    rawMsg.includes("quota") ||
    rawMsg.includes("Quota exceeded");

  const isInternalSdkAssertion =
    rawMsg.includes("INTERNAL ASSERTION FAILED") ||
    rawMsg.includes("ID: b815") ||
    rawMsg.includes("nullValue");

  const isTransientTransport =
    rawMsg.includes("ping timeout") ||
    rawMsg.includes("latency ping");

  const errInfo: FirestoreErrorInfo = {
    error: rawMsg,
    authInfo: {
      userId: LogSanitizer.maskUid(auth.currentUser?.uid),
      email: LogSanitizer.maskEmail(auth.currentUser?.email),
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: LogSanitizer.maskBusinessId(auth.currentUser?.tenantId),
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: LogSanitizer.maskEmail(provider.email),
      })) || []
    },
    operationType,
    path: path ? LogSanitizer.sanitizeString(path) : null
  };

  if (isQuota) {
    logger.warn('Firestore Quota Limit Reached:', errInfo);
    throw new Error(`Quota limite Firestore atteint pour cette journée (Free tier database read/write limit).`);
  }

  if (isInternalSdkAssertion) {
    logger.error('Firestore Fatal SDK Assertion Captured:', errInfo);
    throw new Error(`Erreur interne deterministe du client Firestore (INTERNAL ASSERTION FAILED): ${rawMsg}`);
  }

  if (isTransientTransport) {
    logger.warn('Firestore Transport Notice:', errInfo);
    throw new Error(`Une interruption temporaire du réseau Firestore s'est produite.`);
  }

  logger.error('Firestore Error Captured:', errInfo);
  throw new Error(JSON.stringify(errInfo));
}

// Global safe database accessor helpers
export function getDbDoc(path: string, ...pathSegments: string[]) {
  return doc(db, path, ...pathSegments);
}

export function getDbCollection(path: string) {
  return collection(db, path);
}

export function getDbWriteBatch() {
  return writeBatch(db);
}

// Resilient Firestore retry & backoff utilities
export { withFirestoreRetry, isRetriableFirestoreError, isDeterministicFirestoreError, calculateBackoffDelay } from "../services/firestore/firestoreRetry";

// Firebase Analytics (GA4) centralized integration utilities
export { initAnalytics, sendEvent, setAnalyticsConsent, setAnalyticsUser, trackPageView } from "./analytics";
