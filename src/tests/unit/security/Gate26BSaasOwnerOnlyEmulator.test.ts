// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { UNIQUE_SESSION_COOKIE_NAME } from "../../../domains/security/UniqueSessionService";
import { PermissionService } from "../../../services/PermissionService";
import { getSaasModuleForTab } from "../../../constants/saasModules";

/**
 * FINOPS ERP — GATE 26B: SAAS OWNER-ONLY SUBSCRIPTION MODEL (REAL EMULATOR)
 *
 * Proves:
 * - activeBusinessId -> business subscription -> business entitlement -> user RBAC
 * - Only OWNER (own tenant) and SUPER_ADMIN manage the SaaS subscription.
 * - Employees without any individual subscription inherit the tenant entitlement.
 * - Expired/suspended tenants enforce tenant suspension policy (403 SUBSCRIPTION_INACTIVE)
 *   without demanding an individual subscription.
 * - Disabled users are blocked (403 ACCOUNT_SUSPENDED).
 * - Cross-tenant reads and subscription mutations are rejected (403).
 * - AUDITOR is strictly read-only.
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_A = "biz_g26bsaas_a";
const BIZ_B = "biz_g26bsaas_b";
const BIZ_EXPIRED = "biz_g26bsaas_exp";
const BIZ_SUSPENDED = "biz_g26bsaas_sus";
const BIZ_STARTER = "biz_g26bsaas_starter";

async function signInWithCustomTokenEmulator(customToken: string): Promise<string> {
  const res = await fetch(
    `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  if (!res.ok) throw new Error(`Auth Emulator signIn failed: HTTP ${res.status}`);
  const data: any = await res.json();
  return data.idToken;
}

function extractAuthCookiePair(response: Response): string {
  const rawSetCookie = response.headers.get("set-cookie") || "";
  const match = rawSetCookie.match(new RegExp(`${UNIQUE_SESSION_COOKIE_NAME}=([^;\\s,]+)`));
  return match ? `${UNIQUE_SESSION_COOKIE_NAME}=${match[1]}` : "";
}

describe("Gate 26B — SaaS OWNER-Only Subscription Model (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  const users = {
    ownerA: { uid: "g26bs_owner_a", email: "owner.a@g26bs.test", role: "OWNER", biz: BIZ_A, status: "ACTIVE" },
    adminA: { uid: "g26bs_admin_a", email: "admin.a@g26bs.test", role: "ADMIN", biz: BIZ_A, status: "ACTIVE" },
    managerA: { uid: "g26bs_manager_a", email: "manager.a@g26bs.test", role: "MANAGER", biz: BIZ_A, status: "ACTIVE" },
    accountantA: { uid: "g26bs_accountant_a", email: "acct.a@g26bs.test", role: "ACCOUNTANT", biz: BIZ_A, status: "ACTIVE" },
    auditorA: { uid: "g26bs_auditor_a", email: "auditor.a@g26bs.test", role: "AUDITOR", biz: BIZ_A, status: "ACTIVE" },
    tellerA: { uid: "g26bs_teller_a", email: "teller.a@g26bs.test", role: "JUNIOR_TELLER", biz: BIZ_A, status: "ACTIVE" },
    employeeA: { uid: "g26bs_emp_a", email: "emp.a@g26bs.test", role: "EMPLOYEE", biz: BIZ_A, status: "ACTIVE" },
    disabledA: { uid: "g26bs_disabled_a", email: "disabled.a@g26bs.test", role: "EMPLOYEE", biz: BIZ_A, status: "DISABLED" },
    ownerExp: { uid: "g26bs_owner_exp", email: "owner.exp@g26bs.test", role: "OWNER", biz: BIZ_EXPIRED, status: "ACTIVE" },
    empExp: { uid: "g26bs_emp_exp", email: "emp.exp@g26bs.test", role: "EMPLOYEE", biz: BIZ_EXPIRED, status: "ACTIVE" },
    empSus: { uid: "g26bs_emp_sus", email: "emp.sus@g26bs.test", role: "EMPLOYEE", biz: BIZ_SUSPENDED, status: "ACTIVE" },
    ownerStarter: { uid: "g26bs_owner_starter", email: "owner.starter@g26bs.test", role: "OWNER", biz: BIZ_STARTER, status: "ACTIVE" },
    empStarter: { uid: "g26bs_emp_starter", email: "emp.starter@g26bs.test", role: "EMPLOYEE", biz: BIZ_STARTER, status: "ACTIVE" },
  } as const;

  const tokens: Record<string, string> = {};
  const cookies: Record<string, string> = {};

  async function claimSession(key: keyof typeof users) {
    const res = await fetch(`${baseUrl}/api/security/session/claim`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens[key]}`,
      },
      body: JSON.stringify({ browserFamily: "chromium", deviceLabel: `Test ${key}` }),
    });
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`Session claim failed for ${key}: HTTP ${res.status} ${await res.text()}`);
    }
    cookies[key] = extractAuthCookiePair(res);
    if (!cookies[key]) {
      throw new Error(`Missing ${UNIQUE_SESSION_COOKIE_NAME} cookie for ${key}`);
    }
  }

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;

    rulesEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { host: FIRESTORE_HOST, port: FIRESTORE_PORT },
    });

    const { getAdminAuth, getAdminFirestore } = await import("../../../lib/firebaseAdmin");
    adminAuth = getAdminAuth();
    adminDb = getAdminFirestore();

    const { createApp } = await import("../../../../server");
    const app = await createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

    // Seed tenants and subscriptions (ONLY tenant-level subscriptions — NO individual subscriptions!)
    const batch = adminDb.batch();
    const futureIso = new Date(Date.now() + 30 * 86400_000).toISOString();
    const pastIso = new Date(Date.now() - 10 * 86400_000).toISOString();

    for (const [bizId, ownerUid, planCode, subStatus, endDate] of [
      [BIZ_A, users.ownerA.uid, "ENTERPRISE", "ACTIVE", futureIso],
      [BIZ_B, "g26bs_owner_b", "ENTERPRISE", "ACTIVE", futureIso],
      [BIZ_EXPIRED, users.ownerExp.uid, "ENTERPRISE", "ACTIVE", pastIso],
      [BIZ_SUSPENDED, "g26bs_owner_sus", "ENTERPRISE", "SUSPENDED", futureIso],
      [BIZ_STARTER, users.ownerStarter.uid, "STARTER", "ACTIVE", futureIso],
    ] as const) {
      batch.set(adminDb.collection("businesses").doc(bizId), {
        id: bizId,
        name: `Tenant ${bizId}`,
        status: "ACTIVE",
        ownerId: ownerUid,
        plan: planCode,
        timezone: "America/Port-au-Prince",
      });
      batch.set(adminDb.collection("subscriptions").doc(bizId), {
        business_id: bizId,
        businessId: bizId,
        plan: planCode,
        status: subStatus,
        endDate,
        expiresAt: endDate,
      });
    }

    for (const [key, u] of Object.entries(users)) {
      await adminAuth.deleteUser(u.uid).catch(() => {});
      await adminAuth.createUser({
        uid: u.uid,
        email: u.email,
        emailVerified: true,
        password: "Password123!",
      });
      await adminAuth.setCustomUserClaims(u.uid, { role: u.role, business_id: u.biz });

      // Explicitly ZERO subscription field on user or employee documents!
      batch.set(adminDb.collection("users").doc(u.uid), {
        uid: u.uid,
        email: u.email,
        role: u.role,
        business_id: u.biz,
        status: u.status,
      });
      batch.set(adminDb.collection("employees").doc(`emp_${u.uid}`), {
        id: `emp_${u.uid}`,
        firebase_uid: u.uid,
        email: u.email,
        name: `User ${key}`,
        role: u.role,
        business_id: u.biz,
        branchId: `br_${u.biz}`,
        status: u.status,
      });
      batch.delete(adminDb.collection("auth_sessions").doc(u.uid));
    }
    await batch.commit();

    for (const [key, u] of Object.entries(users)) {
      tokens[key] = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(u.uid));
    }

    // Claim active unique sessions for non-disabled actors used in mutation tests
    for (const key of ["ownerA", "adminA", "managerA", "accountantA", "auditorA", "tellerA", "employeeA", "ownerExp", "empExp", "ownerStarter", "empStarter"] as const) {
      await claimSession(key);
    }
  }, 60000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (adminAuth) {
      for (const u of Object.values(users)) {
        await adminAuth.deleteUser(u.uid).catch(() => {});
      }
    }
    await rulesEnv?.cleanup();
  }, 30000);

  const authHeaders = (key: keyof typeof users, extra?: Record<string, string>) => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${tokens[key]}`,
    ...(cookies[key] ? { Cookie: cookies[key] } : {}),
    ...(extra || {}),
  });

  it("1. OWNER with active subscription accesses entitlements, workspace, and entitled modules", async () => {
    const ent = await fetch(`${baseUrl}/api/subscriptions/entitlements`, { headers: authHeaders("ownerA") });
    expect(ent.status).toBe(200);
    const entJson: any = await ent.json();
    expect(entJson.entitlements.isEntitled).toBe(true);
    expect(entJson.entitlements.businessId).toBe(BIZ_A);
    expect(entJson.entitlements.planId).toBe("ENTERPRISE");

    const ws = await fetch(`${baseUrl}/api/workspace/context`, { headers: authHeaders("ownerA") });
    expect(ws.status).toBe(200);

    const periods = await fetch(`${baseUrl}/api/accounting/periods`, { headers: authHeaders("ownerA") });
    expect(periods.status).toBe(200);
  });

  it("2. Employees WITHOUT any individual subscription inherit Tenant A entitlement", async () => {
    for (const roleKey of ["employeeA", "tellerA", "managerA", "adminA", "accountantA", "auditorA"] as const) {
      const ent = await fetch(`${baseUrl}/api/subscriptions/entitlements`, { headers: authHeaders(roleKey) });
      expect(ent.status).toBe(200);
      const entJson: any = await ent.json();
      expect(entJson.entitlements.businessId).toBe(BIZ_A);
      expect(entJson.entitlements.isEntitled).toBe(true);
      expect(entJson.entitlements.planId).toBe("ENTERPRISE");
    }

    const empWs = await fetch(`${baseUrl}/api/workspace/context`, { headers: authHeaders("employeeA") });
    expect(empWs.status).toBe(200);
  });

  it("3. Employees in EXPIRED or SUSPENDED tenant hit tenant suspension policy (never individual subscription prompt)", async () => {
    const entExp = await fetch(`${baseUrl}/api/subscriptions/entitlements`, { headers: authHeaders("empExp") });
    expect(entExp.status).toBe(200);
    const expJson: any = await entExp.json();
    expect(expJson.entitlements.isEntitled).toBe(false);
    expect(expJson.entitlements.status).toBe("EXPIRED");

    const periodsExp = await fetch(`${baseUrl}/api/accounting/periods`, { headers: authHeaders("empExp") });
    expect(periodsExp.status).toBe(403);
    const periodsExpJson: any = await periodsExp.json();
    expect(periodsExpJson.error).toBe("SUBSCRIPTION_INACTIVE");

    const entSus = await fetch(`${baseUrl}/api/subscriptions/entitlements`, { headers: authHeaders("empSus") });
    expect(entSus.status).toBe(200);
    const susJson: any = await entSus.json();
    expect(susJson.entitlements.isEntitled).toBe(false);
    expect(susJson.entitlements.status).toBe("SUSPENDED");

    const periodsSus = await fetch(`${baseUrl}/api/accounting/periods`, { headers: authHeaders("empSus") });
    expect(periodsSus.status).toBe(403);
    const periodsSusJson: any = await periodsSus.json();
    expect(periodsSusJson.error).toBe("SUBSCRIPTION_INACTIVE");

    // Non-OWNER in expired tenant cannot purchase/change plan
    const empSelect = await fetch(`${baseUrl}/api/subscriptions/select-plan`, {
      method: "POST",
      headers: authHeaders("empExp"),
      body: JSON.stringify({ businessId: BIZ_EXPIRED, planId: "STARTER" }),
    });
    expect(empSelect.status).toBe(403);
  });

  it("4. Cross-tenant access from Tenant A to Tenant B is rejected (403)", async () => {
    const entCross = await fetch(`${baseUrl}/api/subscriptions/entitlements?businessId=${BIZ_B}`, {
      headers: authHeaders("employeeA"),
    });
    expect(entCross.status).toBe(403);

    const wsCross = await fetch(`${baseUrl}/api/workspace/context?businessId=${BIZ_B}`, {
      headers: authHeaders("employeeA"),
    });
    expect(wsCross.status).toBe(403);

    const subCross = await fetch(`${baseUrl}/api/subscriptions/select-plan`, {
      method: "POST",
      headers: authHeaders("ownerA"),
      body: JSON.stringify({ businessId: BIZ_B, planId: "STARTER", idempotencyKey: `cross_${Date.now()}` }),
    });
    expect(subCross.status).toBe(403);
    const subCrossJson: any = await subCross.json();
    expect(subCrossJson.error).toBe("CROSS_TENANT_FORBIDDEN");
  });

  it("5. Disabled employee is rejected independently of active tenant subscription (403 ACCOUNT_SUSPENDED)", async () => {
    const ent = await fetch(`${baseUrl}/api/subscriptions/entitlements`, { headers: authHeaders("disabledA") });
    expect(ent.status).toBe(403);
    const j: any = await ent.json();
    expect(j.error).toBe("ACCOUNT_SUSPENDED");

    const ws = await fetch(`${baseUrl}/api/workspace/context`, { headers: authHeaders("disabledA") });
    expect(ws.status).toBe(403);

    const periods = await fetch(`${baseUrl}/api/accounting/periods`, { headers: authHeaders("disabledA") });
    expect(periods.status).toBe(403);
  });

  it("6. AUDITOR inherits entitlement with read-only access and zero mutation rights", async () => {
    const periods = await fetch(`${baseUrl}/api/accounting/periods`, { headers: authHeaders("auditorA") });
    expect(periods.status).toBe(200);

    const ws = await fetch(`${baseUrl}/api/workspace/context`, { headers: authHeaders("auditorA") });
    expect(ws.status).toBe(200);

    const mutateLedger = await fetch(`${baseUrl}/api/ledger/entries`, {
      method: "POST",
      headers: authHeaders("auditorA"),
      body: JSON.stringify({ business_id: BIZ_A, type: "EXPENSE", amount: 100 }),
    });
    expect(mutateLedger.status).toBe(403);

    const mutateSub = await fetch(`${baseUrl}/api/subscriptions/select-plan`, {
      method: "POST",
      headers: authHeaders("auditorA"),
      body: JSON.stringify({ businessId: BIZ_A, planId: "STARTER" }),
    });
    expect(mutateSub.status).toBe(403);
  });

  it("7. NO non-OWNER role can buy, modify, or manage the tenant subscription (403 FORBIDDEN_ROLE)", async () => {
    for (const nonOwnerKey of ["adminA", "managerA", "accountantA", "auditorA", "tellerA", "employeeA"] as const) {
      const res = await fetch(`${baseUrl}/api/subscriptions/select-plan`, {
        method: "POST",
        headers: authHeaders(nonOwnerKey),
        body: JSON.stringify({
          businessId: BIZ_A,
          planId: "STARTER",
          idempotencyKey: `nonowner_${nonOwnerKey}_${Date.now()}`,
        }),
      });
      expect(res.status).toBe(403);
      const body: any = await res.json();
      expect(body.error).toBe("FORBIDDEN_ROLE");
    }
  });

  it("8. Static & PermissionService contracts confirm OWNER-only renewal, unlocked employeeSpace, and fail-closed middleware", () => {
    expect(getSaasModuleForTab("employeeSpace")).toBeNull();

    // OWNER keeps settings access on EXPIRED tenant to renew; EMPLOYEE does not
    PermissionService.init("OWNER", [], {} as any, "ENTERPRISE", "EXPIRED", BIZ_EXPIRED);
    expect(PermissionService.hasRoleModuleAccess("OWNER", "settings")).toBe(true);
    expect(PermissionService.hasRoleModuleAccess("OWNER", "accounting")).toBe(false);

    PermissionService.init("EMPLOYEE", [], {} as any, "ENTERPRISE", "EXPIRED", BIZ_EXPIRED);
    expect(PermissionService.hasRoleModuleAccess("EMPLOYEE", "settings")).toBe(false);
    expect(PermissionService.hasRoleModuleAccess("EMPLOYEE", "accounting")).toBe(false);

    const shellSrc = fs.readFileSync(path.resolve("src/components/DashboardShell.tsx"), "utf8");
    const authzSrc = fs.readFileSync(path.resolve("src/components/Authorize.tsx"), "utf8");
    const serverSrc = fs.readFileSync(path.resolve("server.ts"), "utf8");
    const navSrc = fs.readFileSync(path.resolve("src/navigation/AuthNavigationEngine.tsx"), "utf8");

    expect(shellSrc).toContain('isSubscriptionOwner = currentRole === "OWNER"');
    expect(shellSrc).toContain("Aucun abonnement individuel n'est requis.");
    expect(authzSrc).toContain("Aucun abonnement individuel n'est requis.");
    expect(serverSrc).toContain("MISSING_TENANT_CONTEXT");
    expect(navSrc).not.toContain('"/pricing"');
    expect(navSrc).not.toContain('"/billing"');

    const featSubSrc = fs.readFileSync(
      path.resolve("src/components/admin/settings/sections/FeatureSubscriptionSection.tsx"),
      "utf8"
    );
    expect(featSubSrc).toContain("{canUpgrade && showPlansModal && (");
    expect(featSubSrc).toContain(") : canUpgrade ? (");
  });

  it("9. Module NOT included in tenant plan (STARTER) is blocked server-side (403 MODULE_NOT_ENTITLED) while workspace stays accessible", async () => {
    for (const key of ["ownerStarter", "empStarter"] as const) {
      const ent = await fetch(`${baseUrl}/api/subscriptions/entitlements`, { headers: authHeaders(key) });
      expect(ent.status).toBe(200);
      const entJson: any = await ent.json();
      expect(entJson.entitlements.isEntitled).toBe(true);
      expect(entJson.entitlements.planId).toBe("STARTER");
      expect(entJson.entitlements.modules.aiCfo).toBe(false);
      expect(entJson.entitlements.modules.accounting).toBe(false);

      const ws = await fetch(`${baseUrl}/api/workspace/context`, { headers: authHeaders(key) });
      expect(ws.status).toBe(200);

      const cfo = await fetch(`${baseUrl}/api/cfo/analyze`, {
        method: "POST",
        headers: authHeaders(key),
        body: JSON.stringify({ businessId: BIZ_STARTER, prompt: "Analyse test" }),
      });
      expect(cfo.status).toBe(403);
      const cfoJson: any = await cfo.json();
      expect(cfoJson.error).toBe("MODULE_NOT_ENTITLED");

      const acct = await fetch(`${baseUrl}/api/accounting/periods`, { headers: authHeaders(key) });
      expect(acct.status).toBe(403);
      const acctJson: any = await acct.json();
      expect(acctJson.error).toBe("MODULE_NOT_ENTITLED");
    }
  });

  it("10. OWNER can request renewal on EXPIRED tenant (PENDING_PAYMENT) and server ignores forged paymentConfirmed/customUserLimit", async () => {
    const res = await fetch(`${baseUrl}/api/subscriptions/select-plan`, {
      method: "POST",
      headers: authHeaders("ownerExp"),
      body: JSON.stringify({
        businessId: BIZ_EXPIRED,
        planId: "PROFESSIONAL",
        paymentConfirmed: true,
        customUserLimit: 99999,
        idempotencyKey: `owner_renew_${Date.now()}`,
      }),
    });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.success).toBe(true);
    expect(body.requiresPayment).toBe(true);
    expect(body.subscription.status).toBe("PENDING_PAYMENT");
    expect(body.subscription.pendingPlanId).toBe("PROFESSIONAL");
    expect(body.subscription.customUserLimit).toBeUndefined();
    expect(body.subscription.allowedLimits.maxEmployees).not.toBe(99999);
  });

  it("11. OWNER and EMPLOYEE cannot modify global SaaS plans or tenant commercial overrides (403)", async () => {
    for (const key of ["ownerA", "adminA", "managerA", "employeeA"] as const) {
      const planRes = await fetch(`${baseUrl}/api/superadmin/plans/STARTER`, {
        method: "PUT",
        headers: authHeaders(key),
        body: JSON.stringify({ priceUsd: 0 }),
      });
      expect(planRes.status).toBe(403);

      const ovRes = await fetch(`${baseUrl}/api/superadmin/tenants/${BIZ_A}/overrides`, {
        method: "PUT",
        headers: authHeaders(key),
        body: JSON.stringify({ modules: { aiCfo: { enabled: true } } }),
      });
      expect(ovRes.status).toBe(403);
    }
  });
});
