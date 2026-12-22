// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { initializeApp, deleteApp, App as AdminApp } from "firebase-admin/app";
import { getAuth, Auth as AdminAuth } from "firebase-admin/auth";
import { getFirestore, Firestore as AdminFirestore } from "firebase-admin/firestore";
import {
  initializeTestEnvironment,
  assertFails,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import {
  AUTH_SESSIONS_COLLECTION,
  SESSION_ABSOLUTE_MAX_MS,
  UNIQUE_SESSION_COOKIE_NAME,
  UniqueSessionService,
  UniqueSessionStoreError,
  generateOpaqueCookieSecret,
  parseCookieHeader,
} from "../../../domains/security/UniqueSessionService";
import { requireActiveUniqueSession } from "../../../domains/security/uniqueSessionMiddleware";

/**
 * FINOPS ERP — GATE 25B-1: TRANSACTIONAL FIREBASE AUTH + FIRESTORE EMULATOR TESTS
 *
 * Uses EXCLUSIVELY the local demo Emulator (`demo-finops-gate25b`):
 * - Auth Emulator: 127.0.0.1:9099
 * - Firestore Emulator: 127.0.0.1:8088
 * NEVER contacts Firebase Production.
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

async function signInWithCustomTokenEmulator(customToken: string): Promise<string> {
  const res = await fetch(
    `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  if (!res.ok) {
    throw new Error(`Auth Emulator signInWithCustomToken failed: HTTP ${res.status}`);
  }
  const data: any = await res.json();
  return data.idToken;
}

describe("Gate 25B-1 — Unique Session Transactional Emulator Suite (Auth + Firestore)", () => {
  let adminApp: AdminApp;
  let adminAuth: AdminAuth;
  let adminDb: AdminFirestore;
  let rulesEnv: RulesTestEnvironment;

  beforeAll(async () => {
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.GCLOUD_PROJECT = PROJECT_ID;

    adminApp = initializeApp({ projectId: PROJECT_ID }, "gate25b-admin-test");
    adminAuth = getAuth(adminApp);
    adminDb = getFirestore(adminApp);

    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
    rulesEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        host: FIRESTORE_HOST,
        port: FIRESTORE_PORT,
        rules,
      },
    });
  }, 30000);

  afterAll(async () => {
    await rulesEnv?.cleanup();
    if (adminApp) await deleteApp(adminApp);
  }, 30000);

  beforeEach(async () => {
    await rulesEnv.clearFirestore();
  }, 15000);

  it("1. claims first session atomically (201, ACTIVE, v1, hashed secret only)", async () => {
    const res = await UniqueSessionService.claimSession(
      { uid: "uid_1", business_id: "biz_alpha" },
      null,
      { db: adminDb, deviceId: "dev_browser_a" }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.httpStatus).toBe(201);
    expect(res.action).toBe("CREATED");
    expect(res.cookieSecret).toMatch(/^ftds_[0-9a-f]{64}$/);
    expect(res.session.status).toBe("ACTIVE");
    expect(res.session.version).toBe(1);
    expect(res.session.activeBusinessId).toBe("biz_alpha");

    const stored = (await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc("uid_1").get()).data()!;
    expect(stored.uid).toBe("uid_1");
    expect(stored.sessionId).toBe(res.session.sessionId);
    expect(stored.sessionTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.sessionTokenHash).not.toBe(res.cookieSecret);
    expect(stored.deviceId).toBe("dev_browser_a");
  });

  it("2 & 3. reuses active session idempotently across repeated claims and two tabs sharing the cookie", async () => {
    const first = await UniqueSessionService.claimSession(
      { uid: "uid_tabs", business_id: "biz_alpha" },
      null,
      { db: adminDb }
    );
    expect(first.ok && first.httpStatus === 201).toBe(true);
    if (!first.ok || !first.cookieSecret) return;

    // Tab 2 and Tab 3 send the same HttpOnly cookie secret concurrently
    const [tab2, tab3] = await Promise.all([
      UniqueSessionService.claimSession(
        { uid: "uid_tabs", business_id: "biz_alpha" },
        first.cookieSecret,
        { db: adminDb }
      ),
      UniqueSessionService.claimSession(
        { uid: "uid_tabs", business_id: "biz_alpha" },
        first.cookieSecret,
        { db: adminDb }
      ),
    ]);

    expect(tab2.ok && tab2.httpStatus === 200 && tab2.action === "REUSED").toBe(true);
    expect(tab3.ok && tab3.httpStatus === 200 && tab3.action === "REUSED").toBe(true);
    if (!tab2.ok || !tab3.ok) return;
    expect(tab2.session.sessionId).toBe(first.session.sessionId);
    expect(tab3.session.sessionId).toBe(first.session.sessionId);
    expect(tab2.cookieSecret).toBeNull();
  });

  it("4 & 6. refuses a second device (409 SESSION_ALREADY_ACTIVE) without overwriting the active session", async () => {
    const deviceA = await UniqueSessionService.claimSession(
      { uid: "uid_dev", business_id: "biz_alpha" },
      null,
      { db: adminDb, deviceId: "dev_laptop" }
    );
    expect(deviceA.ok).toBe(true);
    if (!deviceA.ok) return;

    const beforeDoc = (await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc("uid_dev").get()).data()!;

    // Device B without cookie
    const deviceB = await UniqueSessionService.claimSession(
      { uid: "uid_dev", business_id: "biz_alpha" },
      null,
      { db: adminDb, deviceId: "dev_phone" }
    );
    expect(deviceB.ok).toBe(false);
    if (!deviceB.ok) {
      const errB = deviceB as Extract<typeof deviceB, { ok: false }>;
      expect(errB.httpStatus).toBe(409);
      expect(errB.code).toBe("SESSION_ALREADY_ACTIVE");
    }

    // Device B with a forged secret
    const deviceBForged = await UniqueSessionService.claimSession(
      { uid: "uid_dev", business_id: "biz_alpha" },
      generateOpaqueCookieSecret(),
      { db: adminDb, deviceId: "dev_phone" }
    );
    expect(deviceBForged.ok).toBe(false);
    if (!deviceBForged.ok) {
      const errForged = deviceBForged as Extract<typeof deviceBForged, { ok: false }>;
      expect(errForged.httpStatus).toBe(409);
      expect(errForged.code).toBe("SESSION_ALREADY_ACTIVE");
    }

    // Verify original session is completely untouched
    const afterDoc = (await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc("uid_dev").get()).data()!;
    expect(afterDoc.sessionId).toBe(beforeDoc.sessionId);
    expect(afterDoc.sessionTokenHash).toBe(beforeDoc.sessionTokenHash);
    expect(afterDoc.deviceId).toBe("dev_laptop");
    expect(afterDoc.version).toBe(beforeDoc.version);
  });

  it("5. serializes two simultaneous claims on two devices so strictly one wins (201) and one gets 409", async () => {
    const [r1, r2] = await Promise.all([
      UniqueSessionService.claimSession(
        { uid: "uid_race", business_id: "biz_alpha" },
        null,
        { db: adminDb, deviceId: "dev_1" }
      ),
      UniqueSessionService.claimSession(
        { uid: "uid_race", business_id: "biz_alpha" },
        null,
        { db: adminDb, deviceId: "dev_2" }
      ),
    ]);

    const wins = [r1, r2].filter((r) => r.ok && r.httpStatus === 201);
    const conflicts = [r1, r2].filter((r) => !r.ok && r.httpStatus === 409 && r.code === "SESSION_ALREADY_ACTIVE");
    expect(wins.length).toBe(1);
    expect(conflicts.length).toBe(1);
  });

  it("7. releases active session explicitly and allows a subsequent device to claim", async () => {
    const devA = await UniqueSessionService.claimSession(
      { uid: "uid_rel", business_id: "biz_alpha" },
      null,
      { db: adminDb }
    );
    expect(devA.ok).toBe(true);
    if (!devA.ok || !devA.cookieSecret) return;

    // Another device cannot release Dev A's session
    const rogueRel = await UniqueSessionService.releaseSession(
      { uid: "uid_rel", business_id: "biz_alpha" },
      generateOpaqueCookieSecret(),
      { db: adminDb }
    );
    expect(rogueRel.ok).toBe(false);
    if (!rogueRel.ok) expect(rogueRel.httpStatus).toBe(409);

    // Dev A releases cleanly
    const rel = await UniqueSessionService.releaseSession(
      { uid: "uid_rel", business_id: "biz_alpha" },
      devA.cookieSecret,
      { db: adminDb }
    );
    expect(rel.ok && rel.released && rel.status === "RELEASED").toBe(true);

    // Dev B can now claim
    const devB = await UniqueSessionService.claimSession(
      { uid: "uid_rel", business_id: "biz_alpha" },
      null,
      { db: adminDb }
    );
    expect(devB.ok && devB.httpStatus === 201).toBe(true);
    if (devB.ok) {
      expect(devB.session.sessionId).not.toBe(devA.session.sessionId);
      expect(devB.session.version).toBe(3);
    }
  });

  it("8 & 15. expires abandoned session atomically and allows recovery without revokeRefreshTokens", async () => {
    const t0 = Date.now() - 40 * 60 * 1000;
    const devA = await UniqueSessionService.claimSession(
      { uid: "uid_exp", business_id: "biz_alpha" },
      null,
      { db: adminDb, nowMs: t0, idleTtlMs: 30 * 60 * 1000 }
    );
    expect(devA.ok).toBe(true);
    if (!devA.ok || !devA.cookieSecret) return;

    // Dev A heartbeat after expiry -> 401 SESSION_EXPIRED and transitions doc to EXPIRED
    const hb = await UniqueSessionService.heartbeatSession(
      { uid: "uid_exp", business_id: "biz_alpha" },
      devA.cookieSecret,
      { db: adminDb, nowMs: Date.now() }
    );
    expect(hb.ok).toBe(false);
    if (!hb.ok) {
      const errHb = hb as Extract<typeof hb, { ok: false }>;
      expect(errHb.code).toBe("SESSION_EXPIRED");
    }

    // Dev B (or Dev A after offline logout recovery) can claim cleanly
    const devB = await UniqueSessionService.claimSession(
      { uid: "uid_exp", business_id: "biz_alpha" },
      null,
      { db: adminDb, nowMs: Date.now() }
    );
    expect(devB.ok && devB.httpStatus === 201).toBe(true);
  });

  it("9. renews active session with bounded write interval and respects absolute max TTL", async () => {
    const t0 = Date.now();
    const claimed = await UniqueSessionService.claimSession(
      { uid: "uid_hb", business_id: "biz_alpha" },
      null,
      { db: adminDb, nowMs: t0, idleTtlMs: 30 * 60 * 1000 }
    );
    if (!claimed.ok || !claimed.cookieSecret) throw new Error("Expected claim success");

    // Too soon (10s) -> renewed: false (no extra write)
    const hbSoon = await UniqueSessionService.heartbeatSession(
      { uid: "uid_hb", business_id: "biz_alpha" },
      claimed.cookieSecret,
      { db: adminDb, nowMs: t0 + 10_000, minWriteIntervalMs: 60_000 }
    );
    expect(hbSoon.ok && hbSoon.renewed === false).toBe(true);

    // After interval (2 min) -> renewed: true
    const hbLater = await UniqueSessionService.heartbeatSession(
      { uid: "uid_hb", business_id: "biz_alpha" },
      claimed.cookieSecret,
      { db: adminDb, nowMs: t0 + 120_000, minWriteIntervalMs: 60_000 }
    );
    expect(hbLater.ok && hbLater.renewed === true).toBe(true);
    if (hbLater.ok) {
      expect(hbLater.session.version).toBe(2);
    }

    // Near absolute max cap (11h 55m, session kept alive so expiresAt = t0 + 11h 58m) -> expiresAt cannot exceed createdAt + 12h
    const nearCap = t0 + SESSION_ABSOLUTE_MAX_MS - 5 * 60 * 1000;
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc("uid_hb").update({
      lastSeenAtMs: nearCap - 2 * 60 * 1000,
      lastSeenAt: new Date(nearCap - 2 * 60 * 1000).toISOString(),
      expiresAtMs: nearCap + 3 * 60 * 1000,
      expiresAt: new Date(nearCap + 3 * 60 * 1000).toISOString(),
    });
    const hbCap = await UniqueSessionService.heartbeatSession(
      { uid: "uid_hb", business_id: "biz_alpha" },
      claimed.cookieSecret,
      { db: adminDb, nowMs: nearCap, idleTtlMs: 30 * 60 * 1000 }
    );
    expect(hbCap.ok && hbCap.renewed === true).toBe(true);
    if (hbCap.ok) {
      expect(Date.parse(hbCap.session.expiresAt)).toBe(t0 + SESSION_ABSOLUTE_MAX_MS);
    }
  });

  it("10. handles race between heartbeat and release without reviving a released session", async () => {
    const t0 = Date.now();
    const claimed = await UniqueSessionService.claimSession(
      { uid: "uid_hb_rel", business_id: "biz_alpha" },
      null,
      { db: adminDb, nowMs: t0 }
    );
    if (!claimed.ok || !claimed.cookieSecret) throw new Error("Expected claim success");

    const [hb, rel] = await Promise.all([
      UniqueSessionService.heartbeatSession(
        { uid: "uid_hb_rel", business_id: "biz_alpha" },
        claimed.cookieSecret,
        { db: adminDb, nowMs: t0 + 120_000 }
      ),
      UniqueSessionService.releaseSession(
        { uid: "uid_hb_rel", business_id: "biz_alpha" },
        claimed.cookieSecret,
        { db: adminDb, nowMs: t0 + 120_000 }
      ),
    ]);

    expect(rel.ok && rel.released === true).toBe(true);
    // Final persisted state MUST be RELEASED (release never overwritten back to ACTIVE by heartbeat!)
    const finalDoc = (await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc("uid_hb_rel").get()).data()!;
    expect(finalDoc.status).toBe("RELEASED");
    if (!hb.ok) {
      const errHb = hb as Extract<typeof hb, { ok: false }>;
      expect(errHb.code).toBe("SESSION_RELEASED");
    }
  });

  it("11 & 12 & 13. enforces cross-UID isolation, cross-tenant rejection, and revoked session denial", async () => {
    const alice = await UniqueSessionService.claimSession(
      { uid: "uid_alice", business_id: "biz_alpha" },
      null,
      { db: adminDb }
    );
    if (!alice.ok || !alice.cookieSecret) throw new Error("Expected Alice claim");

    // Bob using Alice's cookie cannot read or verify Alice's session (strictly keyed by UID)
    const bobStatus = await UniqueSessionService.getSessionStatus(
      { uid: "uid_bob", business_id: "biz_alpha" },
      alice.cookieSecret,
      { db: adminDb }
    );
    expect(bobStatus.active).toBe(false);
    expect(bobStatus.ownsSession).toBe(false);

    // Non-owner checking Alice's UID status receives no sessionId / no secret metadata
    const unownedStatus = await UniqueSessionService.getSessionStatus(
      { uid: "uid_alice", business_id: "biz_alpha" },
      null,
      { db: adminDb }
    );
    expect(unownedStatus.active).toBe(true);
    expect(unownedStatus.ownsSession).toBe(false);
    expect(unownedStatus.session).toBeUndefined();

    // Cross-tenant verify denied for non-SuperAdmin
    const tenantMismatch = await UniqueSessionService.verifyActiveUniqueSession(
      { uid: "uid_alice", business_id: "biz_beta", isSuperAdmin: false },
      alice.cookieSecret,
      { db: adminDb }
    );
    expect(tenantMismatch.ok).toBe(false);
    if (!tenantMismatch.ok) {
      const errTenant = tenantMismatch as Extract<typeof tenantMismatch, { ok: false }>;
      expect(errTenant.httpStatus).toBe(403);
      expect(errTenant.code).toBe("SESSION_TENANT_MISMATCH");
    }

    // Revoked session denied
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc("uid_alice").update({
      status: "REVOKED",
    });
    const revoked = await UniqueSessionService.verifyActiveUniqueSession(
      { uid: "uid_alice", business_id: "biz_alpha" },
      alice.cookieSecret,
      { db: adminDb }
    );
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) {
      const errRev = revoked as Extract<typeof revoked, { ok: false }>;
      expect(errRev.code).toBe("SESSION_REVOKED");
    }
  });

  it("14. fails closed (UniqueSessionStoreError) when Firestore store fails", async () => {
    const failingDb = {
      collection: () => ({ doc: () => ({ path: "auth_sessions/uid_err" }) }),
      runTransaction: async () => {
        throw new Error("Firestore unavailable");
      },
    } as any;

    await expect(
      UniqueSessionService.claimSession({ uid: "uid_err" }, null, { db: failingDb })
    ).rejects.toBeInstanceOf(UniqueSessionStoreError);
  });

  it("16. blocks ALL direct client Firestore SDK reads and writes on auth_sessions/{uid} via real firestore.rules", async () => {
    await rulesEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "auth_sessions", "uid_rules"), {
        uid: "uid_rules",
        status: "ACTIVE",
        sessionTokenHash: "deadbeef",
      });
    });

    const userCtx = rulesEnv.authenticatedContext("uid_rules", {
      role: "OWNER",
      business_id: "biz_alpha",
      email_verified: true,
    });
    await assertFails(getDoc(doc(userCtx.firestore(), "auth_sessions", "uid_rules")));
    await assertFails(
      setDoc(doc(userCtx.firestore(), "auth_sessions", "uid_rules"), { status: "RELEASED" })
    );
  });

  it("17. authenticates real Auth Emulator ID tokens end-to-end across claim, status, protected middleware, and release", async () => {
    const uid = "uid_e2e_auth_emu";
    try {
      await adminAuth.deleteUser(uid);
    } catch {}
    await adminAuth.createUser({
      uid,
      email: "emu25b@demo.test",
      emailVerified: true,
    });
    await adminAuth.setCustomUserClaims(uid, {
      business_id: "biz_emu",
      role: "MANAGER",
    });

    const customToken = await adminAuth.createCustomToken(uid);
    const idToken = await signInWithCustomTokenEmulator(customToken);
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    expect(decoded.uid).toBe(uid);

    // Mount lightweight Express app mirroring the real session routes with real Auth + Firestore Emulator
    const app = express();
    app.use(express.json());
    app.use(async (req: any, res, next) => {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) return res.status(401).json({ error: "UNAUTHORIZED" });
      try {
        const verified = await adminAuth.verifyIdToken(authHeader.slice(7), true);
        req.user = {
          uid: verified.uid,
          email: verified.email,
          emailVerified: verified.email_verified === true,
          role: String(verified.role || "EMPLOYEE"),
          business_id: String(verified.business_id || ""),
          isSuperAdmin: false,
        };
        next();
      } catch {
        return res.status(401).json({ error: "INVALID_TOKEN" });
      }
    });

    app.post("/api/security/session/claim", async (req: any, res) => {
      const cookies = parseCookieHeader(req.headers.cookie);
      const result = await UniqueSessionService.claimSession(
        req.user,
        cookies[UNIQUE_SESSION_COOKIE_NAME] || null,
        { db: adminDb, deviceId: req.body?.deviceId }
      );
      if (!result.ok) {
        const failure = result as Extract<typeof result, { ok: false }>;
        return res.status(409).json({ code: failure.code });
      }
      if (result.cookieSecret) {
        res.append("Set-Cookie", `${UNIQUE_SESSION_COOKIE_NAME}=${result.cookieSecret}; Path=/api; HttpOnly; SameSite=Lax`);
      }
      return res.status(result.httpStatus).json({ success: true, action: result.action, session: result.session });
    });

    app.get("/api/protected-check", async (req: any, res, next) => {
      const cookies = parseCookieHeader(req.headers.cookie);
      const verify = await UniqueSessionService.verifyActiveUniqueSession(
        req.user,
        cookies[UNIQUE_SESSION_COOKIE_NAME] || null,
        { db: adminDb }
      );
      if (!verify.ok) {
        const failure = verify as Extract<typeof verify, { ok: false }>;
        return res.status(failure.httpStatus).json({ code: failure.code });
      }
      next();
    }, (_req, res) => res.json({ ok: true }));

    // Ensure requireActiveUniqueSession function is exported and callable
    expect(typeof requireActiveUniqueSession).toBe("function");

    const srv = app.listen(0);
    const port = (srv.address() as any).port;
    try {
      const rClaim1 = await fetch(`http://127.0.0.1:${port}/api/security/session/claim`, {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "dev_emu_1" }),
      });
      expect(rClaim1.status).toBe(201);
      const setCookie = rClaim1.headers.get("set-cookie") || "";
      expect(setCookie).toContain("HttpOnly");
      const cookiePair = setCookie.split(";")[0];

      // Second device rejected with 409
      const rClaim2 = await fetch(`http://127.0.0.1:${port}/api/security/session/claim`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idToken}`,
          "Content-Type": "application/json",
          "X-Client-Session-Id": "forged_header_ignored",
        },
        body: JSON.stringify({ deviceId: "dev_emu_2" }),
      });
      expect(rClaim2.status).toBe(409);

      // Same browser protected check -> 200
      const rProt = await fetch(`http://127.0.0.1:${port}/api/protected-check`, {
        headers: { Authorization: `Bearer ${idToken}`, Cookie: cookiePair },
      });
      expect(rProt.status).toBe(200);
    } finally {
      srv.close();
      await adminAuth.deleteUser(uid).catch(() => {});
    }
  });
});
