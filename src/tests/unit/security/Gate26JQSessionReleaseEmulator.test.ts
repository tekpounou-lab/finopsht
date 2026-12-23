// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import http from "node:http";
import {
  AUTH_SESSIONS_COLLECTION,
  UNIQUE_SESSION_COOKIE_NAME,
  generateOpaqueCookieSecret,
  readUniqueSessionCookies
} from "../../../domains/security/UniqueSessionService";
import { uniqueSessionRouter } from "../../../routes/uniqueSessionRoutes";
import {
  getAdminApp,
  getAdminAuth,
  getAdminFirestore,
  resetFirebaseAdminStateForTests
} from "../../../lib/firebaseAdmin";

/**
 * FINOPS ERP — GATE 26J-Q: Session Release Emulator Suite (Auth 9099 + Firestore 8088)
 * Strictly isolated to demo project `demo-finops-gate25b`. Never accesses real databases.
 */
const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1:8088";

async function signInWithCustomTokenEmulator(customToken: string): Promise<string> {
  const res = await fetch(
    `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true })
    }
  );
  if (!res.ok) throw new Error(`Auth Emulator sign-in failed: HTTP ${res.status}`);
  const data: any = await res.json();
  return data.idToken;
}

function extractCookieValueFromSetCookie(setCookies: string[], name: string): string | null {
  for (const header of setCookies) {
    const first = header.split(";")[0]?.trim() || "";
    const eqIdx = first.indexOf("=");
    if (eqIdx > 0 && first.slice(0, eqIdx).trim() === name) {
      return decodeURIComponent(first.slice(eqIdx + 1).trim());
    }
  }
  return null;
}

describe("Gate 26J-Q — Session Release End-to-End Emulator Suite", () => {
  let adminAuth: ReturnType<typeof getAdminAuth>;
  let adminDb: ReturnType<typeof getAdminFirestore>;
  let server: http.Server;
  let baseUrl: string;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;
    delete process.env.K_SERVICE;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    await resetFirebaseAdminStateForTests();

    getAdminApp();
    adminAuth = getAdminAuth();
    adminDb = getAdminFirestore();

    const app = express();
    app.use(express.json());
    app.use("/api/security/session", uniqueSessionRouter);

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  }, 30000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = savedEnv;
    await resetFirebaseAdminStateForTests();
  });

  beforeEach(async () => {
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc("g26jq_user_1").delete().catch(() => {});
  }, 20000);

  it(
    "1. claim -> release sets RELEASED, bumps version, records releasedAt, clears both cookies, and allows re-login",
    async () => {
      const uid = "g26jq_user_1";
      const email = "g26jq_user_1@example.test";
      await adminAuth.createUser({ uid, email, emailVerified: true }).catch(() => {});
      const customToken = await adminAuth.createCustomToken(uid);
      const idToken = await signInWithCustomTokenEmulator(customToken);

      // 1. Claim session (ACTIVE, v1)
      const claimRes = await fetch(`${baseUrl}/api/security/session/claim`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idToken}`,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          "X-Forwarded-Proto": "https"
        },
        body: JSON.stringify({ deviceId: "dev_g26jq_1" })
      });
      expect(claimRes.status).toBe(201);
      const claimBody: any = await claimRes.json();
      expect(claimBody.action).toBe("CREATED");
      expect(claimBody.session.status).toBe("ACTIVE");
      expect(claimBody.session.version).toBe(1);

      const claimSetCookies = claimRes.headers.getSetCookie();
      const sessionSecret = extractCookieValueFromSetCookie(
        claimSetCookies,
        UNIQUE_SESSION_COOKIE_NAME
      );
      expect(sessionSecret).toBeTruthy();

      // 2. Rogue cookie release must fail with 409 and keep session ACTIVE v1
      const rogueSecret = generateOpaqueCookieSecret();
      const rogueRes = await fetch(`${baseUrl}/api/security/session/release`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idToken}`,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=${rogueSecret}`
        },
        body: "{}"
      });
      expect(rogueRes.status).toBe(409);
      const rogueBody: any = await rogueRes.json();
      expect(rogueBody.code).toBe("SESSION_TOKEN_MISMATCH");

      const stillActive = (
        await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uid).get()
      ).data()!;
      expect(stillActive.status).toBe("ACTIVE");
      expect(stillActive.version).toBe(1);

      // 3. Valid release EVEN when a stale legacy cookie appears AFTER the valid CHIPS cookie
      const relRes = await fetch(`${baseUrl}/api/security/session/release`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idToken}`,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          "X-Forwarded-Proto": "https",
          Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=${sessionSecret}; ${UNIQUE_SESSION_COOKIE_NAME}=${rogueSecret}`
        },
        body: "{}"
      });
      expect(relRes.status).toBe(200);
      const relBody: any = await relRes.json();
      expect(relBody.success).toBe(true);
      expect(relBody.released).toBe(true);
      expect(relBody.status).toBe("RELEASED");

      const clearCookies = relRes.headers.getSetCookie();
      expect(clearCookies.some((c) => c.includes("Partitioned") && c.includes("Max-Age=0"))).toBe(
        true
      );
      expect(
        clearCookies.some(
          (c) => c.includes("SameSite=Lax") && !c.includes("Partitioned") && c.includes("Max-Age=0")
        )
      ).toBe(true);

      // Verify Firestore doc metadata directly
      const releasedDoc = (
        await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uid).get()
      ).data()!;
      expect(releasedDoc.status).toBe("RELEASED");
      expect(releasedDoc.version).toBe(2);
      expect(typeof releasedDoc.releasedAt).toBe("string");
      expect(Date.parse(releasedDoc.releasedAt)).toBeGreaterThanOrEqual(
        Date.parse(releasedDoc.createdAt)
      );

      // Confirm no raw token was stored in Firestore
      expect(releasedDoc.sessionTokenHash).not.toBe(sessionSecret);
      expect(
        readUniqueSessionCookies({
          headers: { cookie: `${UNIQUE_SESSION_COOKIE_NAME}=${sessionSecret}` }
        })
      ).toEqual([sessionSecret]);

      // 4. Subsequent fresh login without old cookie must SUCCEED (201 CREATED, ACTIVE, v3, releasedAt: null)
      const reloginRes = await fetch(`${baseUrl}/api/security/session/claim`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idToken}`,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest"
        },
        body: JSON.stringify({ deviceId: "dev_g26jq_2" })
      });
      expect(reloginRes.status).toBe(201);
      const reloginBody: any = await reloginRes.json();
      expect(reloginBody.action).toBe("CREATED");
      expect(reloginBody.session.status).toBe("ACTIVE");
      expect(reloginBody.session.version).toBe(3);

      const newDoc = (await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uid).get()).data()!;
      expect(newDoc.status).toBe("ACTIVE");
      expect(newDoc.version).toBe(3);
      expect(newDoc.releasedAt).toBeNull();
    },
    30000
  );
});
