import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { AddressInfo } from "net";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const {
  mockStore,
  mockTokens,
  adminControl,
  mockClientAuth
} = vi.hoisted(() => ({
  mockStore: new Map<string, any>(),
  mockTokens: new Map<string, any>(),
  adminControl: {
    authInitError: null as Error | null,
    firestoreInitError: null as Error | null,
    firestoreOpError: null as Error | null,
    failOnCollection: null as string | null,
    onVerifyIdToken: null as (() => Promise<void>) | null
  },
  mockClientAuth: {
    currentUser: {
      uid: "usr_owner_alpha",
      getIdToken: vi.fn(async () => "tok_owner_alpha")
    } as any
  }
}));

function buildDocSnapshot(docPath: string) {
  const data = mockStore.get(docPath);
  const exists = data !== undefined;
  return {
    exists,
    id: docPath.split("/").pop() || "",
    data: () => (data ? structuredClone(data) : undefined)
  };
}

function queryCollection(
  colPath: string,
  filters: Array<{ field: string; op: string; value: any }>,
  limitCount?: number
) {
  const docs: any[] = [];
  for (const [k, v] of mockStore.entries()) {
    if (!k.startsWith(`${colPath}/`) || k.slice(colPath.length + 1).includes("/")) {
      continue;
    }
    let matched = true;
    for (const f of filters) {
      const actual = v?.[f.field];
      if (f.op === "==" && actual !== f.value) {
        matched = false;
        break;
      }
      if (f.op === "in" && (!Array.isArray(f.value) || !f.value.includes(actual))) {
        matched = false;
        break;
      }
    }
    if (matched) {
      docs.push({
        id: k.slice(colPath.length + 1),
        exists: true,
        data: () => structuredClone(v)
      });
    }
  }
  const sliced = typeof limitCount === "number" ? docs.slice(0, limitCount) : docs;
  return {
    empty: sliced.length === 0,
    size: sliced.length,
    docs: sliced
  };
}

function maybeThrowFirestoreOpError(colPath: string) {
  if (!adminControl.firestoreOpError) return;
  if (!adminControl.failOnCollection || adminControl.failOnCollection === colPath || adminControl.failOnCollection === "*") {
    throw adminControl.firestoreOpError;
  }
}

function createCollectionRef(
  colPath: string,
  filters: Array<{ field: string; op: string; value: any }> = [],
  limitCount?: number
): any {
  return {
    where: (field: string, op: string, value: any) =>
      createCollectionRef(colPath, [...filters, { field, op, value }], limitCount),
    select: () => createCollectionRef(colPath, filters, limitCount),
    limit: (n: number) => createCollectionRef(colPath, filters, n),
    get: async () => {
      maybeThrowFirestoreOpError(colPath);
      return queryCollection(colPath, filters, limitCount);
    },
    doc: (docId?: string) => {
      const id = docId || `doc_${Math.random().toString(36).slice(2, 9)}`;
      const fullPath = `${colPath}/${id}`;
      return {
        id,
        path: fullPath,
        colPath,
        collection: (sub: string) => createCollectionRef(`${fullPath}/${sub}`),
        get: async () => {
          maybeThrowFirestoreOpError(colPath);
          return buildDocSnapshot(fullPath);
        },
        set: async (data: any, opts?: { merge?: boolean }) => {
          maybeThrowFirestoreOpError(colPath);
          if (opts?.merge) {
            const prev = mockStore.get(fullPath) || {};
            mockStore.set(fullPath, { ...prev, ...structuredClone(data) });
          } else {
            mockStore.set(fullPath, structuredClone(data));
          }
        },
        update: async (data: any) => {
          maybeThrowFirestoreOpError(colPath);
          const prev = mockStore.get(fullPath) || {};
          mockStore.set(fullPath, { ...prev, ...structuredClone(data) });
        }
      };
    }
  };
}

vi.mock("../../../lib/firebase", () => ({
  auth: mockClientAuth,
  db: {}
}));

vi.mock("../../../lib/firebaseAdmin", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/firebaseAdmin")>(
    "../../../lib/firebaseAdmin"
  );
  const adminDb = {
    collection: (colPath: string) => createCollectionRef(colPath),
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      const staged: Array<{ path: string; colPath: string; data: any; merge?: boolean }> = [];
      const tx = {
        get: async (ref: any) => {
          if (ref?.colPath) maybeThrowFirestoreOpError(ref.colPath);
          return ref.get();
        },
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          staged.push({
            path: ref.path,
            colPath: ref.colPath || String(ref.path || "").split("/")[0],
            data: structuredClone(data),
            merge: opts?.merge
          });
        },
        update: (ref: any, data: any) => {
          staged.push({
            path: ref.path,
            colPath: ref.colPath || String(ref.path || "").split("/")[0],
            data: structuredClone(data),
            merge: true
          });
        },
        delete: (ref: any) => {
          mockStore.delete(ref.path);
        }
      };
      const result = await cb(tx);
      for (const write of staged) {
        maybeThrowFirestoreOpError(write.colPath);
      }
      for (const write of staged) {
        if (write.merge) {
          const prev = mockStore.get(write.path) || {};
          mockStore.set(write.path, { ...prev, ...write.data });
        } else {
          mockStore.set(write.path, write.data);
        }
      }
      return result;
    }
  };

  return {
    ...actual,
    getAdminAuth: () => {
      if (adminControl.authInitError) throw adminControl.authInitError;
      return {
        verifyIdToken: async (token: string) => {
          if (adminControl.onVerifyIdToken) {
            await adminControl.onVerifyIdToken();
          }
          const decoded = mockTokens.get(token);
          if (!decoded) {
            const err: any = new Error("Decoding Firebase ID token failed.");
            err.code = "auth/argument-error";
            throw err;
          }
          return decoded;
        }
      };
    },
    getAdminFirestore: () => {
      if (adminControl.firestoreInitError) throw adminControl.firestoreInitError;
      return adminDb;
    }
  };
});

import { createApp } from "../../../../server";
import { resolveFirebaseAdminConfig } from "../../../lib/firebaseAdmin";
import { classifyFirebaseBackendError } from "../../../lib/firebaseErrorClassifier";
import { safeFetchJson, SafeFetchError } from "../../../utils/safeFetch";
import { TillSessionEngine } from "../../../domains/cash/services/TillSessionEngine";
import { TillSessionModal } from "../../../components/cash/TillSessionModal";
import AttendanceOverrideDialog, {
  canAllowAttendanceOverrideCommit
} from "../../../components/attendance/AttendanceOverrideDialog";

const BIZ_ALPHA = "biz_alpha";
const BIZ_BETA = "biz_beta";

describe("FINOPS P0 — Firebase Admin 503 Diagnostic, Vercel WIF & Fail-Closed UI/API Gate", () => {
  let server: any;
  let baseUrl: string;
  const originalEnv = { ...process.env };

  async function apiRequest(
    path: string,
    options: { method?: string; token?: string; body?: any; headers?: Record<string, string> } = {}
  ) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method || "GET",
      headers: {
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.headers || {})
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    mockStore.clear();
    mockTokens.clear();
    adminControl.authInitError = null;
    adminControl.firestoreInitError = null;
    adminControl.firestoreOpError = null;
    adminControl.failOnCollection = null;
    adminControl.onVerifyIdToken = null;

    mockTokens.set("tok_owner_alpha", {
      uid: "usr_owner_alpha",
      email: "owner@alpha.ht",
      email_verified: true,
      business_id: BIZ_ALPHA,
      role: "OWNER"
    });
    mockTokens.set("tok_teller_alpha", {
      uid: "usr_teller_alpha",
      email: "teller@alpha.ht",
      email_verified: true,
      business_id: BIZ_ALPHA,
      role: "JUNIOR_TELLER",
      branch_id: "br_1"
    });
    mockTokens.set("tok_auditor_alpha", {
      uid: "usr_auditor_alpha",
      email: "auditor@alpha.ht",
      email_verified: true,
      business_id: BIZ_ALPHA,
      role: "AUDITOR"
    });
    mockTokens.set("tok_owner_beta", {
      uid: "usr_owner_beta",
      email: "owner@beta.ht",
      email_verified: true,
      business_id: BIZ_BETA,
      role: "OWNER"
    });

    mockStore.set(`businesses/${BIZ_ALPHA}`, {
      id: BIZ_ALPHA,
      name: "Alpha Corp",
      status: "ACTIVE",
      timezone: "America/Port-au-Prince"
    });
    mockStore.set(`businesses/${BIZ_BETA}`, {
      id: BIZ_BETA,
      name: "Beta Corp",
      status: "ACTIVE",
      timezone: "America/Port-au-Prince"
    });

    mockStore.set("users/usr_owner_alpha", {
      id: "usr_owner_alpha",
      business_id: BIZ_ALPHA,
      role: "OWNER",
      status: "ACTIVE"
    });
    mockStore.set("users/usr_teller_alpha", {
      id: "usr_teller_alpha",
      business_id: BIZ_ALPHA,
      role: "JUNIOR_TELLER",
      branch_id: "br_1",
      status: "ACTIVE"
    });
    mockStore.set("users/usr_auditor_alpha", {
      id: "usr_auditor_alpha",
      business_id: BIZ_ALPHA,
      role: "AUDITOR",
      status: "ACTIVE"
    });
    mockStore.set("users/usr_owner_beta", {
      id: "usr_owner_beta",
      business_id: BIZ_BETA,
      role: "OWNER",
      status: "ACTIVE"
    });

    mockStore.set("employees/emp_1", {
      id: "emp_1",
      business_id: BIZ_ALPHA,
      branchId: "br_1",
      name: "Jean Marc",
      email: "jean.marc@alpha.ht",
      matricule: "MAT-001",
      role: "SENIOR_TELLER",
      status: "ACTIVE",
      isActive: true
    });
    mockStore.set("employees/emp_other_teller", {
      id: "emp_other_teller",
      business_id: BIZ_ALPHA,
      branchId: "br_1",
      name: "Paul Other",
      email: "paul@alpha.ht",
      role: "JUNIOR_TELLER",
      status: "ACTIVE",
      isActive: true
    });

    mockStore.set("cash_tills/till_alpha_1", {
      id: "till_alpha_1",
      business_id: BIZ_ALPHA,
      branch_id: "br_1",
      name: "Caisse Principale HTG",
      currency: "HTG",
      linked_account_code: "1010",
      assigned_teller_id: "usr_teller_alpha",
      balance_cents: 150_000,
      status: "OPEN",
      created_at: "2026-06-01T12:00:00.000Z",
      updated_at: "2026-06-01T12:00:00.000Z"
    });
    mockStore.set("cash_tills/till_alpha_other", {
      id: "till_alpha_other",
      business_id: BIZ_ALPHA,
      branch_id: "br_1",
      name: "Caisse Secondaire HTG",
      currency: "HTG",
      linked_account_code: "1011",
      assigned_teller_id: "emp_other_teller",
      balance_cents: 50_000,
      status: "OPEN",
      created_at: "2026-06-01T12:00:00.000Z",
      updated_at: "2026-06-01T12:00:00.000Z"
    });
    mockStore.set("cash_tills/till_beta_1", {
      id: "till_beta_1",
      business_id: BIZ_BETA,
      branch_id: "br_beta",
      name: "Caisse Beta",
      currency: "HTG",
      linked_account_code: "1010",
      balance_cents: 80_000,
      status: "OPEN",
      created_at: "2026-06-01T12:00:00.000Z",
      updated_at: "2026-06-01T12:00:00.000Z"
    });

    mockStore.set("ledger_transactions/gl_alpha_1", {
      id: "gl_alpha_1",
      business_id: BIZ_ALPHA,
      status: "POSTED",
      date: "2026-06-15",
      amount_cents: 150_000,
      currency: "HTG",
      debit_account_code: "1010",
      credit_account_code: "4000",
      metadata: { till_id: "till_alpha_1" },
      created_at: "2026-06-15T14:00:00.000Z"
    });

    mockStore.set("internal_transfers/trf_pending_1", {
      id: "trf_pending_1",
      business_id: BIZ_ALPHA,
      source_type: "TILL",
      source_id: "till_alpha_1",
      destination_type: "SAFE",
      destination_id: "safe_1",
      amount_cents: 25_000,
      currency: "HTG",
      status: "PENDING_APPROVAL",
      created_at: "2026-06-15T15:00:00.000Z"
    });

    const app = await createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    process.env = { ...originalEnv };
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server = null;
    }
  });

  it("1. Returns explicit sanitized 503 with CREDENTIALS_UNAVAILABLE when Firebase Admin credentials are missing", async () => {
    adminControl.authInitError = new Error(
      "FIREBASE_ADMIN_NOT_CONFIGURED: Firebase Admin credentials are missing in Vercel runtime (Bearer secret-key-leak)."
    );

    const balRes = await apiRequest(
      `/api/cash/tills/till_alpha_1/balance?businessId=${BIZ_ALPHA}`,
      { token: "tok_owner_alpha" }
    );
    expect(balRes.status).toBe(503);
    expect(balRes.json.error).toBe("ADMIN_AUTH_UNAVAILABLE");
    expect(balRes.json.code).toBe("FIREBASE_ADMIN_CREDENTIALS_UNAVAILABLE");
    expect(balRes.json.category).toBe("CREDENTIALS_UNAVAILABLE");
    expect(JSON.stringify(balRes.json)).not.toContain("secret-key-leak");

    adminControl.authInitError = null;
    adminControl.firestoreInitError = new Error(
      "Could not load the default credentials. Browse to docs for details."
    );

    const searchRes = await apiRequest(
      `/api/attendance/employees/search?q=jean&businessId=${BIZ_ALPHA}`,
      { token: "tok_owner_alpha" }
    );
    expect(searchRes.status).toBe(503);
    expect(searchRes.json.error).toBe("AUTH_VERIFICATION_UNAVAILABLE");
    expect(searchRes.json.code).toBe("FIREBASE_ADMIN_CREDENTIALS_UNAVAILABLE");
    expect(searchRes.json.category).toBe("CREDENTIALS_UNAVAILABLE");
  });

  it("2. Succeeds cleanly (200) on both /balance and /employees/search when Firebase Admin is properly initialized", async () => {
    const balRes = await apiRequest(
      `/api/cash/tills/till_alpha_1/balance?businessId=${BIZ_ALPHA}`,
      { token: "tok_teller_alpha" }
    );
    expect(balRes.status).toBe(200);
    expect(balRes.json.success).toBe(true);
    expect(balRes.json.ledger_balance).toBe(150_000);
    expect(balRes.json.pending_reserved).toBe(25_000);
    expect(balRes.json.available_balance).toBe(125_000);

    const searchRes = await apiRequest(
      `/api/attendance/employees/search?q=jean&businessId=${BIZ_ALPHA}`,
      { token: "tok_owner_alpha" }
    );
    expect(searchRes.status).toBe(200);
    expect(searchRes.json.success).toBe(true);
    expect(searchRes.json.employees).toHaveLength(1);
    expect(searchRes.json.employees[0].id).toBe("emp_1");
  });

  it("3. Validates Vercel WIF configuration/headers AND maps WIF OIDC/exchange failures to 503 WIF_FAILURE without token leaks", async () => {
    const resolved = resolveFirebaseAdminConfig(
      {
        VERCEL: "1",
        VERCEL_ENV: "production",
        GCP_PROJECT_NUMBER: "231531725507",
        GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel-finops",
        GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "vercel-finops",
        GCP_SERVICE_ACCOUNT_EMAIL: "finops-backend-sa@finopsht.iam.gserviceaccount.com",
        FIREBASE_ADMIN_PROJECT_ID: "finopsht"
      } as NodeJS.ProcessEnv,
      { oidcTokenSupplier: async () => "eyJfake.oidc.payload" }
    );
    expect(resolved.credentialSource).toBe("vercel_wif");
    expect(resolved.wifAuthClient).toBeDefined();

    // Stub underlying OAuth token exchange inside ExternalAccountClient to assert gRPC enumerable headers
    vi.spyOn(resolved.wifAuthClient!, "getAccessToken").mockResolvedValue({
      token: "ya29.mock_wif_access_token",
      res: null
    } as any);
    const reqHeaders = await resolved.wifAuthClient!.getRequestHeaders();
    expect(Object.keys(reqHeaders)).toContain("authorization");
    expect(reqHeaders.authorization).toBe("Bearer ya29.mock_wif_access_token");

    // Simulate runtime WIF token exchange failure during Firestore verification without leaking JWT/OIDC
    adminControl.firestoreInitError = new Error(
      "VERCEL_WIF_TOKEN_EXCHANGE_FAILED: oidc token eyJhbGciOiJSUzI1NiJ9.secretPayloadPart.signaturePart rejected"
    );

    const searchRes = await apiRequest(
      `/api/attendance/employees/search?q=jean&businessId=${BIZ_ALPHA}`,
      { token: "tok_owner_alpha" }
    );
    expect(searchRes.status).toBe(503);
    expect(searchRes.json.error).toBe("AUTH_VERIFICATION_UNAVAILABLE");
    expect(searchRes.json.code).toBe("VERCEL_WIF_TOKEN_EXCHANGE_FAILED");
    expect(searchRes.json.category).toBe("WIF_FAILURE");
    expect(JSON.stringify(searchRes.json)).not.toContain("secretPayloadPart");
  });

  it("4. Rejects missing or invalid authentication tokens with 401 on both routes", async () => {
    const noAuthBal = await apiRequest(`/api/cash/tills/till_alpha_1/balance?businessId=${BIZ_ALPHA}`);
    expect(noAuthBal.status).toBe(401);
    expect(noAuthBal.json.error).toBe("UNAUTHORIZED");

    const badAuthSearch = await apiRequest(`/api/attendance/employees/search?q=jean`, {
      token: "invalid_jwt_token"
    });
    expect(badAuthSearch.status).toBe(401);
    expect(badAuthSearch.json.error).toBe("INVALID_TOKEN");
  });

  it("5. Rejects unauthorized roles (403) on both till balance and attendance search", async () => {
    const tellerOtherTill = await apiRequest(
      `/api/cash/tills/till_alpha_other/balance?businessId=${BIZ_ALPHA}`,
      { token: "tok_teller_alpha" }
    );
    expect(tellerOtherTill.status).toBe(403);
    expect(tellerOtherTill.json.code).toBe("TILL_ASSIGNED_TO_ANOTHER_TELLER");

    const auditorSearch = await apiRequest(
      `/api/attendance/employees/search?q=jean&businessId=${BIZ_ALPHA}`,
      { token: "tok_auditor_alpha" }
    );
    expect(auditorSearch.status).toBe(403);
    expect(auditorSearch.json.code).toBe("OVERRIDE_FORBIDDEN_FOR_ROLE");
  });

  it("6. Rejects cross-tenant access (403) on both till balance and attendance search", async () => {
    const crossTenantBal = await apiRequest(
      `/api/cash/tills/till_beta_1/balance`,
      { token: "tok_owner_alpha" }
    );
    expect(crossTenantBal.status).toBe(403);
    expect(crossTenantBal.json.code).toBe("FORBIDDEN_TENANT_ACCESS");

    const crossTenantSearch = await apiRequest(
      `/api/attendance/employees/search?q=jean&businessId=${BIZ_BETA}`,
      { token: "tok_owner_alpha" }
    );
    expect(crossTenantSearch.status).toBe(403);
    expect(["FORBIDDEN_TENANT_ACCESS", "CROSS_TENANT_ATTENDANCE_DENIED"]).toContain(
      crossTenantSearch.json.error
    );
  });

  it("7. Returns 404 TILL_NOT_FOUND for nonexistent till", async () => {
    const res = await apiRequest(
      `/api/cash/tills/till_does_not_exist/balance?businessId=${BIZ_ALPHA}`,
      { token: "tok_owner_alpha" }
    );
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("TILL_NOT_FOUND");
  });

  it("8. Propagates till balance error (never returns 0) and renders explicit 'Solde indisponible' with blocked closure", async () => {
    // 8a. gRPC 7 PERMISSION_DENIED during till read -> 503 FIRESTORE_PERMISSION_DENIED (never 400 or 0)
    adminControl.failOnCollection = "cash_tills";
    adminControl.firestoreOpError = Object.assign(
      new Error("7 PERMISSION_DENIED: Missing or insufficient permissions."),
      { code: 7 }
    );

    const deniedRes = await apiRequest(
      `/api/cash/tills/till_alpha_1/balance?businessId=${BIZ_ALPHA}`,
      { token: "tok_owner_alpha" }
    );
    expect(deniedRes.status).toBe(503);
    expect(deniedRes.json.code).toBe("FIRESTORE_PERMISSION_DENIED");
    expect(deniedRes.json.category).toBe("PERMISSION_DENIED");
    expect(deniedRes.json.ledger_balance).toBeUndefined();

    // 8b. Frontend TillSessionEngine.getTillBalance rejects cleanly on preview proxy HTML 503
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response("<html><head><title>Starting Server...</title></head><body>Wait</body></html>", {
          status: 503,
          headers: { "Content-Type": "text/html" }
        })
      )
    );
    let caughtErr: any = null;
    try {
      await TillSessionEngine.getTillBalance("till_alpha_1", BIZ_ALPHA);
    } catch (e) {
      caughtErr = e;
    }
    expect(caughtErr).toBeInstanceOf(SafeFetchError);
    expect(caughtErr.isPreviewProxy503).toBe(true);
    expect(caughtErr.category).toBe("PREVIEW_PROXY_503");

    // 8c. TillSessionModal renders explicit "Solde indisponible" and keeps close button disabled
    const modalHtml = renderToStaticMarkup(
      React.createElement(TillSessionModal, {
        isOpen: true,
        onClose: () => {},
        till: mockStore.get("cash_tills/till_alpha_1"),
        currentSession: {
          id: "sess_1",
          till_id: "till_alpha_1",
          business_id: BIZ_ALPHA,
          opened_by: "usr_teller_alpha",
          opened_at: "2026-06-15T12:00:00.000Z",
          opening_balance_cents: 150_000,
          status: "OPEN"
        } as any,
        currentUser: { id: "usr_teller_alpha", name: "Teller Alpha", role: "JUNIOR_TELLER" },
        onSessionUpdated: () => {}
      })
    );
    expect(modalHtml).toContain("Solde indisponible");
    expect(modalHtml).not.toContain("1500 HTG");
    expect(modalHtml).toMatch(/disabled[^>]*>.*Valider le Billetage &amp; Clôturer/s);
  });

  it("9. Enforces strict fail-closed UI guard in AttendanceOverrideDialog when server search/lookup fails despite local employees", async () => {
    // Even if local employees prop exists, missing server verification MUST block submission
    expect(
      canAllowAttendanceOverrideCommit({
        hasSelectedEmployee: true,
        selectedEmployeeCanOverride: true,
        selectedEmployeeServerVerified: false,
        serverRecordVerified: false,
        isLoadingRecord: false,
        searchError: "PREVIEW_PROXY_503",
        recordLoadError: null,
        payrollLocked: false,
        duplicateConflict: false,
        calcValid: true,
        justificationValid: true,
        isSubmitting: false
      })
    ).toBe(false);

    expect(
      canAllowAttendanceOverrideCommit({
        hasSelectedEmployee: true,
        selectedEmployeeCanOverride: true,
        selectedEmployeeServerVerified: true,
        serverRecordVerified: false,
        isLoadingRecord: false,
        searchError: null,
        recordLoadError: "AUTH_VERIFICATION_UNAVAILABLE",
        payrollLocked: false,
        duplicateConflict: false,
        calcValid: true,
        justificationValid: true,
        isSubmitting: false
      })
    ).toBe(false);

    // Only passes when BOTH server search/selection AND server record verification succeeded
    expect(
      canAllowAttendanceOverrideCommit({
        hasSelectedEmployee: true,
        selectedEmployeeCanOverride: true,
        selectedEmployeeServerVerified: true,
        serverRecordVerified: true,
        isLoadingRecord: false,
        searchError: null,
        recordLoadError: null,
        payrollLocked: false,
        duplicateConflict: false,
        calcValid: true,
        justificationValid: true,
        isSubmitting: false
      })
    ).toBe(true);

    // Client safeFetchJson preserves backend error metadata on JSON 503
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            error: "AUTH_VERIFICATION_UNAVAILABLE",
            code: "FIRESTORE_PERMISSION_DENIED",
            category: "PERMISSION_DENIED",
            message: "Accès Firestore Admin refusé."
          }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        )
      )
    );
    await expect(
      safeFetchJson(`/api/attendance/employees/search?q=jean&businessId=${BIZ_ALPHA}`)
    ).rejects.toMatchObject({
      status: 503,
      code: "FIRESTORE_PERMISSION_DENIED",
      category: "PERMISSION_DENIED"
    });

    // Dialog renders with local employees prop while still keeping submit button disabled until server verification
    const dialogHtml = renderToStaticMarkup(
      React.createElement(AttendanceOverrideDialog, {
        isOpen: true,
        onClose: () => {},
        employees: [mockStore.get("employees/emp_1")],
        currentRole: "OWNER" as any,
        currentUser: { uid: "usr_owner_alpha", role: "OWNER" },
        current_business_id: BIZ_ALPHA
      })
    );
    expect(dialogHtml).toContain("Dérogation de Pointage");
    expect(dialogHtml).toMatch(/type="submit"\s+disabled=""/);
  });

  it("10. Handles empty search query and zero-match search cleanly on /api/attendance/employees/search", async () => {
    const emptyQueryRes = await apiRequest(
      `/api/attendance/employees/search?q=&businessId=${BIZ_ALPHA}&limit=10`,
      { token: "tok_owner_alpha" }
    );
    expect(emptyQueryRes.status).toBe(200);
    expect(emptyQueryRes.json.success).toBe(true);
    expect(emptyQueryRes.json.employees.length).toBeGreaterThanOrEqual(2);

    const noMatchRes = await apiRequest(
      `/api/attendance/employees/search?q=employe_introuvable_xyz999&businessId=${BIZ_ALPHA}`,
      { token: "tok_owner_alpha" }
    );
    expect(noMatchRes.status).toBe(200);
    expect(noMatchRes.json.employees).toEqual([]);
    expect(noMatchRes.json.totalMatched).toBe(0);
  });

  it("11. Classifies Firestore quota exceeded (resource-exhausted / gRPC 8) on both routes without falling back to 400 or 200", async () => {
    adminControl.failOnCollection = "ledger_transactions";
    adminControl.firestoreOpError = Object.assign(
      new Error("8 RESOURCE_EXHAUSTED: Quota exceeded."),
      { code: 8 }
    );

    const cashQuotaRes = await apiRequest(
      `/api/cash/tills/till_alpha_1/balance?businessId=${BIZ_ALPHA}`,
      { token: "tok_owner_alpha" }
    );
    expect(cashQuotaRes.status).toBe(429);
    expect(cashQuotaRes.json.code).toBe("FIRESTORE_QUOTA_EXCEEDED");
    expect(cashQuotaRes.json.category).toBe("RESOURCE_EXHAUSTED");

    adminControl.failOnCollection = "employees";
    const attQuotaRes = await apiRequest(
      `/api/attendance/employees/search?q=jean&businessId=${BIZ_ALPHA}`,
      { token: "tok_owner_alpha" }
    );
    expect(attQuotaRes.status).toBe(503);
    expect(attQuotaRes.json.code).toBe("FIRESTORE_QUOTA_EXCEEDED");
    expect(attQuotaRes.json.category).toBe("RESOURCE_EXHAUSTED");
  });

  it("12. Refuses sensitive mutations (attendance override & till session close) cleanly when backend / network is unavailable", async () => {
    // 12a. Attendance override blocked fail-closed on network error
    adminControl.failOnCollection = "attendance_records";
    adminControl.firestoreOpError = Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET"
    });

    const overrideRes = await apiRequest(`/api/attendance/override`, {
      method: "POST",
      token: "tok_owner_alpha",
      body: {
        employeeId: "emp_1",
        date: "2026-06-15",
        checkIn: "08:00",
        checkOut: "17:00",
        status: "NORMAL",
        reason: "Test coupure réseau"
      }
    });
    expect(overrideRes.status).toBe(503);
    expect(overrideRes.json.code).toBe("NETWORK_UNAVAILABLE");
    expect(overrideRes.json.category).toBe("NETWORK_ERROR");
    expect(mockStore.has("attendance_records/att_emp_1_2026-06-15")).toBe(false);

    // 12b. Till closeSessionViaApi refuses when server returns 503
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            error: "FIRESTORE_PERMISSION_DENIED",
            message: "Accès Firestore Admin refusé."
          }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        )
      )
    );
    await expect(
      TillSessionEngine.closeSessionViaApi({
        sessionId: "sess_1",
        tillId: "till_alpha_1",
        businessId: BIZ_ALPHA,
        currency: "HTG",
        actualClosingCents: 150_000,
        operatorId: "usr_teller_alpha",
        operatorName: "Teller Alpha",
        operatorRole: "JUNIOR_TELLER",
        notes: "Clôture impossible si 503"
      })
    ).rejects.toMatchObject({
      code: "FIRESTORE_PERMISSION_DENIED",
      status: 503
    });

    // Direct sanity check on classifier for all categories
    expect(classifyFirebaseBackendError(new Error("FIREBASE_ADMIN_INVALID_KEY_FORMAT")).category).toBe(
      "FIREBASE_ADMIN_INIT_ERROR"
    );
  });

  it("13. Preserves x-vercel-oidc-token header inside Express AsyncLocalStorage for downstream WIF auth calls", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const h = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
    const p = Buffer.from(JSON.stringify({ sub: "als-http-test", exp: nowSec + 600 })).toString("base64url");
    const reqOidcToken = `${h}.${p}.sig`;

    const actualFirebaseAdmin = await vi.importActual<typeof import("../../../lib/firebaseAdmin")>(
      "../../../lib/firebaseAdmin"
    );
    const { externalAccountConfig } = actualFirebaseAdmin.buildVercelWifExternalAccountConfig({
      projectNumber: "231531725507",
      poolId: "vercel-finops",
      providerId: "vercel-finops",
      serviceAccountEmail: "finops-backend-sa@finopsht.iam.gserviceaccount.com"
    });

    const prevSymbol = (globalThis as any)[Symbol.for("@vercel/request-context")];
    delete (globalThis as any)[Symbol.for("@vercel/request-context")];
    let resolvedInsideExpressRoute = "";

    adminControl.onVerifyIdToken = async () => {
      await Promise.resolve();
      resolvedInsideExpressRoute = await externalAccountConfig.subject_token_supplier!.getSubjectToken(
        {} as any
      );
    };

    try {
      const balRes = await apiRequest(
        `/api/cash/tills/till_alpha_1/balance?businessId=${BIZ_ALPHA}`,
        {
          token: "tok_owner_alpha",
          headers: { "x-vercel-oidc-token": reqOidcToken }
        }
      );
      expect(balRes.status).toBe(200);
      expect(resolvedInsideExpressRoute).toBe(reqOidcToken);
    } finally {
      adminControl.onVerifyIdToken = null;
      if (prevSymbol !== undefined) {
        (globalThis as any)[Symbol.for("@vercel/request-context")] = prevSymbol;
      }
    }
  });
});
