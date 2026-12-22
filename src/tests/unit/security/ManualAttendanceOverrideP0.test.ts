import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import { AddressInfo } from "net";
import {
  DEFAULT_BUSINESS_TIMEZONE,
  computeManualOverrideMetrics,
  getTodayInBusinessTimezone,
  validateOverrideJustification
} from "../../../domains/attendance/manualOverrideCalculator";

const {
  mockAdminStore,
  mockAuthTokens,
  mockVerifyIdToken,
  faultInjection
} = vi.hoisted(() => ({
  mockAdminStore: new Map<string, any>(),
  mockAuthTokens: new Map<string, any>(),
  mockVerifyIdToken: vi.fn(),
  faultInjection: {
    failWriteOnCollection: null as string | null,
    errorCode: "permission-denied" as "permission-denied" | "resource-exhausted",
    errorMessage: "Simulated Firestore failure"
  }
}));

function buildDocSnapshot(store: Map<string, any>, docPath: string) {
  const data = store.get(docPath);
  const existsVal = data !== undefined;
  return {
    exists: existsVal,
    id: docPath.split("/").pop(),
    data: () => (data ? structuredClone(data) : undefined)
  };
}

function queryStoreCollection(
  store: Map<string, any>,
  colName: string,
  filters: Array<{ field: string; op: string; value: any }>,
  limitCount?: number
) {
  const docs: any[] = [];
  for (const [k, v] of store.entries()) {
    if (!k.startsWith(`${colName}/`) || k.slice(colName.length + 1).includes("/")) {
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
      const id = k.slice(colName.length + 1);
      docs.push({
        id,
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

function createAdminCollectionRef(
  colPath: string,
  filters: Array<{ field: string; op: string; value: any }> = [],
  limitCount?: number
): any {
  return {
    where: (field: string, op: string, value: any) =>
      createAdminCollectionRef(colPath, [...filters, { field, op, value }], limitCount),
    select: () => createAdminCollectionRef(colPath, filters, limitCount),
    limit: (n: number) => createAdminCollectionRef(colPath, filters, n),
    get: async () => queryStoreCollection(mockAdminStore, colPath, filters, limitCount),
    doc: (docId?: string) => {
      const id = docId || `auto_${Math.random().toString(36).slice(2, 10)}`;
      const fullPath = `${colPath}/${id}`;
      return {
        id,
        path: fullPath,
        colPath,
        collection: (subCol: string) => createAdminCollectionRef(`${fullPath}/${subCol}`),
        get: async () => buildDocSnapshot(mockAdminStore, fullPath),
        set: async (data: any, opts?: { merge?: boolean }) => {
          if (opts?.merge) {
            const cur = mockAdminStore.get(fullPath) || {};
            mockAdminStore.set(fullPath, { ...cur, ...structuredClone(data) });
          } else {
            mockAdminStore.set(fullPath, structuredClone(data));
          }
        },
        update: async (data: any) => {
          const cur = mockAdminStore.get(fullPath) || {};
          mockAdminStore.set(fullPath, { ...cur, ...structuredClone(data) });
        },
        delete: async () => {
          mockAdminStore.delete(fullPath);
        }
      };
    }
  };
}

vi.mock("../../../lib/firebaseAdmin", () => {
  const adminDb = {
    collection: (colName: string) => createAdminCollectionRef(colName),
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      // Atomic staging buffer: mirrors real Firestore transaction rollback on error
      const stagedWrites: Array<{ path: string; colPath: string; data: any; merge?: boolean }> = [];
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          stagedWrites.push({
            path: ref.path,
            colPath: ref.colPath || String(ref.path || "").split("/")[0],
            data: structuredClone(data),
            merge: opts?.merge
          });
        },
        update: (ref: any, data: any) => {
          stagedWrites.push({
            path: ref.path,
            colPath: ref.colPath || String(ref.path || "").split("/")[0],
            data: structuredClone(data),
            merge: true
          });
        },
        delete: (ref: any) => {
          mockAdminStore.delete(ref.path);
        }
      };

      const result = await cb(tx);

      // Simulate commit-time Firestore errors (permission-denied / resource-exhausted)
      if (faultInjection.failWriteOnCollection) {
        const hit = stagedWrites.find(
          (w) =>
            faultInjection.failWriteOnCollection === "*" ||
            w.colPath === faultInjection.failWriteOnCollection
        );
        if (hit) {
          const err: any = new Error(faultInjection.errorMessage);
          err.code = faultInjection.errorCode;
          throw err;
        }
      }

      // Commit staged writes atomically ONLY when callback and commit checks succeed
      for (const w of stagedWrites) {
        if (w.merge) {
          const cur = mockAdminStore.get(w.path) || {};
          mockAdminStore.set(w.path, { ...cur, ...w.data });
        } else {
          mockAdminStore.set(w.path, w.data);
        }
      }

      return result;
    }
  };

  return {
    getAdminApp: () => ({ name: "test-manual-override-app" }),
    getAdminFirestore: () => adminDb,
    getAdminAuth: () => ({
      verifyIdToken: mockVerifyIdToken
    })
  };
});

import { attendanceRouter } from "../../../routes/attendanceRoutes";
import { ServerAttendanceService } from "../../../domains/attendance/ServerAttendanceService";
import { getAdminFirestore } from "../../../lib/firebaseAdmin";
import {
  UNIQUE_SESSION_COOKIE_NAME,
  UniqueSessionService
} from "../../../domains/security/UniqueSessionService";

const mockSessionCookies = new Map<string, string>();

const BIZ_ALPHA = "biz_alpha_ht";
const BIZ_BETA = "biz_beta_ht";

describe("FINOPS ERP — Manual Attendance Override Reconstruction (20 Scenarios)", () => {
  let server: any;
  let baseUrl: string;

  async function apiGet(pathUrl: string, token: string) {
    const res = await fetch(`${baseUrl}${pathUrl}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  async function apiPost(pathUrl: string, token: string, body: Record<string, any>) {
    const cookie = mockSessionCookies.get(token);
    const res = await fetch(`${baseUrl}${pathUrl}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(cookie ? { Cookie: cookie } : {})
      },
      body: JSON.stringify(body)
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  function seedBaseFixtures() {
    mockAdminStore.clear();
    mockAuthTokens.clear();
    mockSessionCookies.clear();
    ServerAttendanceService.invalidateServerPayrollLockCache();
    faultInjection.failWriteOnCollection = null;

    // Businesses & attendance rules
    mockAdminStore.set(`businesses/${BIZ_ALPHA}`, {
      id: BIZ_ALPHA,
      name: "FinAyiti Operations",
      settings: { timezone: "America/Port-au-Prince" }
    });
    mockAdminStore.set(`attendance_rules/${BIZ_ALPHA}`, {
      business_id: BIZ_ALPHA,
      timezone: "America/Port-au-Prince",
      standardHoursPerDay: 8,
      scheduledStartTime: "08:00",
      lateToleranceMinutes: 15
      // Note: intentionally NO breakMinutes by default so we prove breaks are never invented
    });

    // Users / Auth identities
    const users = [
      {
        token: "tok_owner_alpha",
        uid: "owner_alpha",
        role: "OWNER",
        business_id: BIZ_ALPHA,
        email: "owner@alpha.ht",
        displayName: "Marc Owner"
      },
      {
        token: "tok_manager_b1",
        uid: "manager_b1",
        role: "MANAGER",
        business_id: BIZ_ALPHA,
        branchId: "branch_1",
        email: "mgr.b1@alpha.ht",
        displayName: "Claire Manager B1"
      },
      {
        token: "tok_supervisor_alpha",
        uid: "supervisor_alpha",
        role: "SUPERVISOR",
        business_id: BIZ_ALPHA,
        branchId: "branch_1",
        email: "sup@alpha.ht",
        displayName: "Paul Supervisor"
      },
      {
        token: "tok_teller_alpha",
        uid: "teller_alpha",
        role: "JUNIOR_TELLER",
        business_id: BIZ_ALPHA,
        branchId: "branch_1",
        email: "teller@alpha.ht",
        displayName: "Luc Caissier"
      },
      {
        token: "tok_owner_beta",
        uid: "owner_beta",
        role: "OWNER",
        business_id: BIZ_BETA,
        email: "owner@beta.ht",
        displayName: "Beta Owner"
      }
    ];

    for (const u of users) {
      mockAuthTokens.set(u.token, {
        uid: u.uid,
        email: u.email,
        role: u.role,
        business_id: u.business_id,
        branch_id: u.branchId,
        email_verified: true
      });
      mockAdminStore.set(`users/${u.uid}`, {
        uid: u.uid,
        email: u.email,
        displayName: u.displayName,
        role: u.role,
        business_id: u.business_id,
        branchId: u.branchId || null,
        status: "ACTIVE"
      });
    }

    // Employees in BIZ_ALPHA
    mockAdminStore.set("employees/emp_jean", {
      id: "emp_jean",
      firstName: "Jean-Baptiste",
      lastName: "Édouard",
      name: "Jean-Baptiste Édouard",
      email: "jean.edouard@alpha.ht",
      matricule: "MAT-2026-001",
      employeeCode: "EMP001",
      business_id: BIZ_ALPHA,
      branchId: "branch_1",
      departmentId: "dept_ops",
      role: "SENIOR_TELLER",
      status: "ACTIVE"
    });
    mockAdminStore.set("employees/emp_sophie", {
      id: "emp_sophie",
      firstName: "Sophie",
      lastName: "Laurent",
      name: "Sophie Laurent",
      email: "sophie.laurent@alpha.ht",
      matricule: "MAT-2026-002",
      business_id: BIZ_ALPHA,
      branchId: "branch_2",
      departmentId: "dept_finance",
      role: "JUNIOR_TELLER",
      status: "ACTIVE"
    });
    mockAdminStore.set("employees/emp_inactive", {
      id: "emp_inactive",
      firstName: "Michel",
      lastName: "Ancien",
      name: "Michel Ancien",
      email: "michel.ancien@alpha.ht",
      matricule: "MAT-2025-999",
      business_id: BIZ_ALPHA,
      branchId: "branch_1",
      departmentId: "dept_ops",
      role: "EMPLOYEE",
      status: "INACTIVE"
    });

    // Employee in BIZ_BETA (other tenant)
    mockAdminStore.set("employees/emp_beta_1", {
      id: "emp_beta_1",
      firstName: "Jean-Baptiste",
      lastName: "Beta",
      name: "Jean-Baptiste Beta",
      email: "jean.beta@beta.ht",
      matricule: "BETA-001",
      business_id: BIZ_BETA,
      branchId: "branch_beta",
      role: "EMPLOYEE",
      status: "ACTIVE"
    });
  }

  beforeEach(async () => {
    seedBaseFixtures();
    const db = getAdminFirestore();
    for (const [token, claim] of mockAuthTokens.entries()) {
      const res = await UniqueSessionService.claimSession(
        { uid: claim.uid, business_id: claim.business_id },
        null,
        { db, deviceId: `dev_${claim.uid}` }
      );
      if (res.ok && res.cookieSecret) {
        mockSessionCookies.set(token, `${UNIQUE_SESSION_COOKIE_NAME}=${res.cookieSecret}`);
      }
    }
    mockVerifyIdToken.mockImplementation(async (token: string) => {
      const claims = mockAuthTokens.get(token);
      if (!claims) throw new Error("Invalid test token");
      return claims;
    });

    const app = express();
    app.use(express.json());
    app.use("/api/attendance", attendanceRouter);
    server = app.listen(0);
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // Scenario 1: Search by name / first name (accent & case insensitive, tenant isolated)
  it("1. Recherche dynamique d'employé par nom / prénom (insensible aux accents et isolée au tenant)", async () => {
    const res = await apiGet("/api/attendance/employees/search?q=edouard", "tok_owner_alpha");
    expect(res.status).toBe(200);
    expect(res.json.timezone).toBe("America/Port-au-Prince");
    expect(res.json.employees).toHaveLength(1);
    expect(res.json.employees[0].id).toBe("emp_jean");
    expect(res.json.employees[0].isActive).toBe(true);
    expect(res.json.employees[0].canOverride).toBe(true);
    // Must NEVER return Jean-Baptiste Beta from another tenant
    expect(res.json.employees.some((e: any) => e.id === "emp_beta_1")).toBe(false);
  });

  // Scenario 2: Search by email or matricule + active/inactive distinction + MANAGER branch scope
  it("2. Recherche d'employé par email ou matricule + distinction actif/inactif + périmètre succursale MANAGER", async () => {
    const byEmail = await apiGet(
      "/api/attendance/employees/search?q=sophie.laurent@alpha.ht",
      "tok_owner_alpha"
    );
    expect(byEmail.status).toBe(200);
    expect(byEmail.json.employees.map((e: any) => e.id)).toEqual(["emp_sophie"]);

    const byMatricule = await apiGet(
      "/api/attendance/employees/search?q=MAT-2026-001",
      "tok_owner_alpha"
    );
    expect(byMatricule.status).toBe(200);
    expect(byMatricule.json.employees.map((e: any) => e.id)).toEqual(["emp_jean"]);

    // Manager B1 sees branch_1 employees (including inactive badged as canOverride:false), NEVER branch_2
    const mgrSearch = await apiGet("/api/attendance/employees/search?q=", "tok_manager_b1");
    expect(mgrSearch.status).toBe(200);
    const ids = mgrSearch.json.employees.map((e: any) => e.id);
    expect(ids).toContain("emp_jean");
    expect(ids).toContain("emp_inactive");
    expect(ids).not.toContain("emp_sophie");
    const inactiveItem = mgrSearch.json.employees.find((e: any) => e.id === "emp_inactive");
    expect(inactiveItem.isActive).toBe(false);
    expect(inactiveItem.canOverride).toBe(false);
  });

  // Scenario 3: Explicit employee selection required (free text / non-existent ID rejected)
  it("3. Sélection explicite requise : texte libre / employé inexistant rejeté sans mutation", async () => {
    const res = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "Jean-Baptiste (texte libre non sélectionné)",
      date: "2026-05-12",
      checkIn: "08:00",
      checkOut: "16:00",
      status: "NORMAL",
      reason: "Tentative sans sélection explicite"
    });
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("TARGET_EMPLOYEE_NOT_FOUND");
  });

  // Scenario 4: Load existing attendance record for (employeeId, date)
  it("4. Chargement d'un pointage existant (y compris session QR sess_xxx) pour une date donnée", async () => {
    mockAdminStore.set("attendance_records/sess_qr_existing", {
      id: "sess_qr_existing",
      employeeId: "emp_jean",
      employeeName: "Jean-Baptiste Édouard",
      business_id: BIZ_ALPHA,
      branchId: "branch_1",
      date: "2026-05-12",
      checkIn: "08:12:00",
      checkOut: "16:42:00",
      plannedHours: 8,
      realHours: 8.5,
      variance: 0.5,
      status: "NORMAL"
    });

    const lookup = await apiGet(
      "/api/attendance/record?employeeId=emp_jean&date=2026-05-12",
      "tok_owner_alpha"
    );
    expect(lookup.status).toBe(200);
    expect(lookup.json.exists).toBe(true);
    expect(lookup.json.record.id).toBe("sess_qr_existing");
    expect(lookup.json.record.checkIn).toBe("08:12:00");
    expect(lookup.json.record.checkOut).toBe("16:42:00");
    expect(lookup.json.timezone).toBe("America/Port-au-Prince");
    expect(lookup.json.rules.scheduledStartTime).toBe("08:00");
    expect(lookup.json.rules.lateToleranceMinutes).toBe(15);
  });

  // Scenario 5: Manual creation when no attendance exists for the date
  it("5. Création d'un pointage manuel si aucun pointage n'existe pour cette date", async () => {
    const lookupBefore = await apiGet(
      "/api/attendance/record?employeeId=emp_jean&date=2026-05-14",
      "tok_owner_alpha"
    );
    expect(lookupBefore.status).toBe(200);
    expect(lookupBefore.json.exists).toBe(false);

    const created = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-14",
      checkIn: "08:05",
      checkOut: "16:35",
      status: "NORMAL",
      reason: "Oubli de badge confirmé par le chef de succursale"
    });
    expect(created.status).toBe(200);
    expect(created.json.created).toBe(true);
    expect(created.json.operationType).toBe("MANUAL_ATTENDANCE_CREATE");
    expect(created.json.record.checkIn).toBe("08:05:00");
    expect(created.json.record.checkOut).toBe("16:35:00");
    expect(created.json.record.realHours).toBe(8.5);
    expect(created.json.record.variance).toBe(0.5);
  });

  // Scenario 6: Correct check-in only (preserving existing check-out)
  it("6. Correction uniquement de l'heure d'entrée (conserve la sortie et recalcule la durée)", async () => {
    mockAdminStore.set("attendance_records/att_emp_jean_2026-05-15", {
      id: "att_emp_jean_2026-05-15",
      employeeId: "emp_jean",
      business_id: BIZ_ALPHA,
      branchId: "branch_1",
      date: "2026-05-15",
      checkIn: "09:30:00",
      checkOut: "17:00:00",
      plannedHours: 8,
      realHours: 7.5,
      status: "LATE"
    });

    const res = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-15",
      checkIn: "08:00",
      status: "NORMAL",
      reason: "Borne hors-ligne à 08h00, arrivée vérifiée sur caméra"
    });
    expect(res.status).toBe(200);
    expect(res.json.operationType).toBe("MANUAL_ATTENDANCE_OVERRIDE");
    expect(res.json.record.checkIn).toBe("08:00:00");
    expect(res.json.record.checkOut).toBe("17:00:00");
    expect(res.json.record.realHours).toBe(9);
    expect(res.json.record.status).toBe("NORMAL");
  });

  // Scenario 7: Correct check-out only (preserving existing check-in)
  it("7. Correction uniquement de l'heure de sortie (conserve l'entrée et recalcule la durée)", async () => {
    mockAdminStore.set("attendance_records/att_emp_jean_2026-05-16", {
      id: "att_emp_jean_2026-05-16",
      employeeId: "emp_jean",
      business_id: BIZ_ALPHA,
      branchId: "branch_1",
      date: "2026-05-16",
      checkIn: "08:00:00",
      checkOut: null,
      plannedHours: 8,
      realHours: 0,
      status: "NORMAL"
    });

    const res = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-16",
      checkOut: "16:30",
      status: "NORMAL",
      reason: "Oubli de badge de sortie validé"
    });
    expect(res.status).toBe(200);
    expect(res.json.record.checkIn).toBe("08:00:00");
    expect(res.json.record.checkOut).toBe("16:30:00");
    expect(res.json.record.realHours).toBe(8.5);
    expect(res.json.record.isIncomplete).toBe(false);
  });

  // Scenario 8: Simultaneous check-in and check-out correction
  it("8. Correction simultanée de l'entrée et de la sortie (ignore tout realHours forgé côté client)", async () => {
    mockAdminStore.set("attendance_records/att_emp_jean_2026-05-17", {
      id: "att_emp_jean_2026-05-17",
      employeeId: "emp_jean",
      business_id: BIZ_ALPHA,
      branchId: "branch_1",
      date: "2026-05-17",
      checkIn: "09:00:00",
      checkOut: "12:00:00",
      plannedHours: 8,
      realHours: 3,
      status: "LATE"
    });

    const res = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-17",
      checkIn: "08:30",
      checkOut: "17:45",
      realHours: 99, // Forged client hours MUST be ignored by authoritative server calculator
      status: "LATE",
      reason: "Correction complète d'entrée et de sortie après contrôle registre papier"
    });
    expect(res.status).toBe(200);
    expect(res.json.record.checkIn).toBe("08:30:00");
    expect(res.json.record.checkOut).toBe("17:45:00");
    expect(res.json.record.realHours).toBe(9.25);
    expect(res.json.record.variance).toBe(1.25);
  });

  // Scenario 9: Automatic hours calculation (with & without tenant-configured break, no invented break, no hardcoded 08:00)
  it("9. Calcul automatique des heures (sans pause inventée par défaut, avec déduction uniquement si configurée)", async () => {
    // No break configured -> 08:00 to 16:30 = 8.5h gross & 8.5h net
    const noBreak = computeManualOverrideMetrics({
      date: "2026-05-18",
      checkIn: "08:00",
      checkOut: "16:30",
      status: "NORMAL",
      rules: { standardHoursPerDay: 8 }
    });
    expect(noBreak.valid).toBe(true);
    expect(noBreak.breakMinutesApplied).toBe(0);
    expect(noBreak.realHours).toBe(8.5);
    expect(noBreak.hasScheduleRule).toBe(false); // Never hardcodes 08:00!

    // Explicit tenant break rule configured (30 min unpaid break) -> 08:00 to 17:00 = 9h gross, 8.5h net
    mockAdminStore.set(`attendance_rules/${BIZ_ALPHA}`, {
      business_id: BIZ_ALPHA,
      timezone: "America/Port-au-Prince",
      standardHoursPerDay: 8,
      scheduledStartTime: "08:00",
      lateToleranceMinutes: 15,
      unpaidBreakMinutes: 30
    });

    const res = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-18",
      checkIn: "08:00",
      checkOut: "17:00",
      status: "NORMAL",
      reason: "Validation journée complète avec pause configurée"
    });
    expect(res.status).toBe(200);
    expect(res.json.record.grossHours).toBe(9);
    expect(res.json.record.breakMinutes).toBe(30);
    expect(res.json.record.realHours).toBe(8.5);
  });

  // Scenario 10: Incomplete punch (check-in only without check-out)
  it("10. Pointage incomplet (entrée seule sans sortie : aucune heure inventée, marqué incomplet)", async () => {
    const calc = computeManualOverrideMetrics({
      date: "2026-05-19",
      checkIn: "08:15",
      checkOut: null,
      status: "NORMAL"
    });
    expect(calc.valid).toBe(true);
    expect(calc.isIncomplete).toBe(true);
    expect(calc.displayDuration).toBe("Pointage incomplet");
    expect(calc.checkOut).toBeNull();
    expect(calc.realHours).toBe(0);

    const res = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-19",
      checkIn: "08:15",
      checkOut: null,
      status: "NORMAL",
      reason: "Entrée manuelle, employé encore en poste"
    });
    expect(res.status).toBe(200);
    expect(res.json.record.checkIn).toBe("08:15:00");
    expect(res.json.record.checkOut).toBeNull();
    expect(res.json.record.isIncomplete).toBe(true);
    expect(res.json.record.realHours).toBe(0);
  });

  // Scenario 11: Overnight shift crossing midnight
  it("11. Shift de nuit traversant minuit (22:00 -> 06:00 = 8h, date de sortie = lendemain)", async () => {
    const res = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-20",
      checkIn: "22:00",
      checkOut: "06:00",
      status: "NORMAL",
      reason: "Quart de nuit sécurité / clôture nocturne"
    });
    expect(res.status).toBe(200);
    expect(res.json.record.isOvernightShift).toBe(true);
    expect(res.json.record.checkOutDate).toBe("2026-05-21");
    expect(res.json.record.realHours).toBe(8);
    expect(res.json.record.variance).toBe(0);
  });

  // Scenario 12: ABSENT status
  it("12. Statut ABSENT : enregistre 0h sans horaires et rejette les horaires contradictoires", async () => {
    const conflict = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-21",
      checkIn: "08:00",
      checkOut: "16:00",
      status: "ABSENT",
      reason: "Test incohérence ABSENT avec horaires"
    });
    expect(conflict.status).toBe(422);
    expect(conflict.json.code).toBe("INVALID_STATUS_TIME_COMBINATION");

    const ok = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-21",
      checkIn: null,
      checkOut: null,
      status: "ABSENT",
      reason: "Absence non justifiée constatée par le superviseur"
    });
    expect(ok.status).toBe(200);
    expect(ok.json.record.status).toBe("ABSENT");
    expect(ok.json.record.checkIn).toBeNull();
    expect(ok.json.record.checkOut).toBeNull();
    expect(ok.json.record.realHours).toBe(0);
  });

  // Scenario 13: EXCUSED status
  it("13. Statut EXCUSED : enregistre absence excusée à 0h sans horaires", async () => {
    const ok = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-22",
      checkIn: null,
      checkOut: null,
      status: "EXCUSED",
      reason: "Certificat médical fourni aux RH"
    });
    expect(ok.status).toBe(200);
    expect(ok.json.record.status).toBe("EXCUSED");
    expect(ok.json.record.checkIn).toBeNull();
    expect(ok.json.record.checkOut).toBeNull();
    expect(ok.json.record.realHours).toBe(0);
  });

  // Scenario 14: Empty or whitespace-only justification rejected
  it("14. Justification vide ou espaces uniquement rejetée (frontend + backend 422 REASON_REQUIRED)", async () => {
    expect(validateOverrideJustification("   ").valid).toBe(false);
    expect(validateOverrideJustification("ab").valid).toBe(false);

    const res = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-23",
      checkIn: "08:00",
      checkOut: "16:00",
      status: "NORMAL",
      reason: "     "
    });
    expect(res.status).toBe(422);
    expect(res.json.code).toBe("REASON_REQUIRED");
  });

  // Scenario 15: Unauthorized roles blocked across search, lookup, and override
  it("15. Utilisateurs non autorisés (SUPERVISOR, JUNIOR_TELLER, MANAGER hors succursale) bloqués en 403", async () => {
    const supSearch = await apiGet("/api/attendance/employees/search?q=jean", "tok_supervisor_alpha");
    expect(supSearch.status).toBe(403);
    expect(supSearch.json.code).toBe("OVERRIDE_FORBIDDEN_FOR_ROLE");

    const tellerLookup = await apiGet(
      "/api/attendance/record?employeeId=emp_jean&date=2026-05-23",
      "tok_teller_alpha"
    );
    expect(tellerLookup.status).toBe(403);
    expect(tellerLookup.json.code).toBe("OVERRIDE_FORBIDDEN_FOR_ROLE");

    const tellerOverride = await apiPost("/api/attendance/override", "tok_teller_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-23",
      checkIn: "08:00",
      checkOut: "16:00",
      status: "NORMAL",
      reason: "Tentative non autorisée"
    });
    expect(tellerOverride.status).toBe(403);
    expect(tellerOverride.json.code).toBe("OVERRIDE_FORBIDDEN_FOR_ROLE");

    // Manager B1 trying to override branch_2 employee -> 403 BRANCH_SCOPE_VIOLATION
    const mgrOtherBranch = await apiPost("/api/attendance/override", "tok_manager_b1", {
      employeeId: "emp_sophie",
      date: "2026-05-23",
      checkIn: "08:00",
      checkOut: "16:00",
      status: "NORMAL",
      reason: "Tentative hors succursale"
    });
    expect(mgrOtherBranch.status).toBe(403);
    expect(mgrOtherBranch.json.code).toBe("BRANCH_SCOPE_VIOLATION");
  });

  // Scenario 16: Cross-tenant attempts blocked across search, lookup, and override
  it("16. Tentatives inter-tenant bloquées en 403 sur recherche, consultation et dérogation", async () => {
    const crossSearch = await apiGet(
      `/api/attendance/employees/search?q=jean&businessId=${BIZ_BETA}`,
      "tok_owner_alpha"
    );
    expect(crossSearch.status).toBe(403);
    expect(crossSearch.json.code).toBe("CROSS_TENANT_ATTENDANCE_DENIED");

    const crossLookup = await apiGet(
      `/api/attendance/record?employeeId=emp_beta_1&date=2026-05-23`,
      "tok_owner_alpha"
    );
    expect(crossLookup.status).toBe(403);
    expect(crossLookup.json.code).toBe("CROSS_TENANT_ATTENDANCE_DENIED");

    const crossOverride = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_beta_1",
      date: "2026-05-23",
      checkIn: "08:00",
      checkOut: "16:00",
      status: "NORMAL",
      reason: "Tentative cross-tenant"
    });
    expect(crossOverride.status).toBe(403);
    expect(crossOverride.json.code).toBe("CROSS_TENANT_ATTENDANCE_DENIED");
  });

  // Scenario 17: Forensic & audit logs contain complete before/after diff and actor identity
  it("17. Audit forensic immuable complet (anciennes/nouvelles valeurs, acteur, rôle, justification, signature)", async () => {
    mockAdminStore.set("attendance_records/att_emp_jean_2026-05-24", {
      id: "att_emp_jean_2026-05-24",
      employeeId: "emp_jean",
      business_id: BIZ_ALPHA,
      branchId: "branch_1",
      date: "2026-05-24",
      checkIn: "08:45:00",
      checkOut: "16:00:00",
      plannedHours: 8,
      realHours: 7.25,
      status: "LATE"
    });

    const res = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-24",
      checkIn: "08:00",
      checkOut: "17:00",
      status: "NORMAL",
      reason: "Rectification horaire validée avec pièces justificatives"
    });
    expect(res.status).toBe(200);
    expect(res.json.forensicLogId).toBeTruthy();
    expect(res.json.auditLogId).toBeTruthy();

    const forensicDoc = mockAdminStore.get(`forensic_logs/${res.json.forensicLogId}`);
    expect(forensicDoc).toBeDefined();
    expect(forensicDoc.actorUid).toBe("owner_alpha");
    expect(forensicDoc.actorRole).toBe("OWNER");
    expect(forensicDoc.businessId).toBe(BIZ_ALPHA);
    expect(forensicDoc.employeeId).toBe("emp_jean");
    expect(forensicDoc.attendanceRecordId).toBe("att_emp_jean_2026-05-24");
    expect(forensicDoc.date).toBe("2026-05-24");
    expect(forensicDoc.oldCheckIn).toBe("08:45:00");
    expect(forensicDoc.newCheckIn).toBe("08:00:00");
    expect(forensicDoc.oldCheckOut).toBe("16:00:00");
    expect(forensicDoc.newCheckOut).toBe("17:00:00");
    expect(forensicDoc.oldStatus).toBe("LATE");
    expect(forensicDoc.newStatus).toBe("NORMAL");
    expect(forensicDoc.oldDurationHours).toBe(7.25);
    expect(forensicDoc.newDurationHours).toBe(9);
    expect(forensicDoc.justification).toBe("Rectification horaire validée avec pièces justificatives");
    expect(forensicDoc.operationType).toBe("MANUAL_ATTENDANCE_OVERRIDE");
    expect(forensicDoc.result).toBe("SUCCESS");
    expect(typeof forensicDoc.signature).toBe("string");
    expect(forensicDoc.signature.length).toBe(64);
  });

  // Scenario 18: Firestore permission-denied & resource-exhausted fail closed with ZERO partial writes
  it("18. Erreur Firestore permission-denied ou quota dépassé (resource-exhausted) -> fail-closed 503 sans écriture partielle", async () => {
    // 18a. permission-denied during forensic_logs commit -> attendance_records must NOT be written
    faultInjection.failWriteOnCollection = "forensic_logs";
    faultInjection.errorCode = "permission-denied";
    faultInjection.errorMessage = "PERMISSION_DENIED: Missing or insufficient permissions";

    const permFail = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-25",
      checkIn: "08:00",
      checkOut: "16:00",
      status: "NORMAL",
      reason: "Test atomicité permission-denied"
    });
    expect(permFail.status).toBe(503);
    expect(permFail.json.code).toBe("FIRESTORE_PERMISSION_DENIED");
    expect(mockAdminStore.get("attendance_records/att_emp_jean_2026-05-25")).toBeUndefined();
    expect(mockAdminStore.get("attendance_logs/att_emp_jean_2026-05-25")).toBeUndefined();

    // 18b. resource-exhausted (quota limit exceeded) -> 503 FIRESTORE_QUOTA_EXCEEDED + zero partial writes
    faultInjection.failWriteOnCollection = "*";
    faultInjection.errorCode = "resource-exhausted";
    faultInjection.errorMessage = "Quota limit exceeded (resource-exhausted)";

    const quotaFail = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-26",
      checkIn: "08:00",
      checkOut: "16:00",
      status: "NORMAL",
      reason: "Test atomicité quota dépassé"
    });
    expect(quotaFail.status).toBe(503);
    expect(quotaFail.json.code).toBe("FIRESTORE_QUOTA_EXCEEDED");
    expect(mockAdminStore.get("attendance_records/att_emp_jean_2026-05-26")).toBeUndefined();
  });

  // Scenario 19: Double submission idempotency (no duplicate records or forensic logs)
  it("19. Double soumission protégée par clé d'idempotence (aucun doublon d'audit ni d'écriture)", async () => {
    const payload = {
      employeeId: "emp_jean",
      date: "2026-05-27",
      checkIn: "08:00",
      checkOut: "16:00",
      status: "NORMAL",
      idempotencyKey: "client_submit_unique_001",
      reason: "Validation double-clic"
    };

    const first = await apiPost("/api/attendance/override", "tok_owner_alpha", payload);
    expect(first.status).toBe(200);
    expect(first.json.idempotentReplay).toBeFalsy();

    const forensicCountAfterFirst = Array.from(mockAdminStore.keys()).filter((k) =>
      k.startsWith("forensic_logs/")
    ).length;

    const second = await apiPost("/api/attendance/override", "tok_owner_alpha", payload);
    expect(second.status).toBe(200);
    expect(second.json.idempotentReplay).toBe(true);
    expect(second.json.forensicLogId).toBe(first.json.forensicLogId);

    const forensicCountAfterSecond = Array.from(mockAdminStore.keys()).filter((k) =>
      k.startsWith("forensic_logs/")
    ).length;
    expect(forensicCountAfterSecond).toBe(forensicCountAfterFirst);
  });

  // Scenario 20: Reload persistence verification + Business Timezone (America/Port-au-Prince)
  it("20. Persistance vérifiée après rechargement + date métier en fuseau America/Port-au-Prince (pas UTC)", async () => {
    // 2026-05-28T02:30:00Z is 2026-05-27 22:30 in America/Port-au-Prince (EDT UTC-4) -> MUST stay 2026-05-27!
    const eveningUtcDate = new Date("2026-05-28T02:30:00.000Z");
    expect(getTodayInBusinessTimezone(DEFAULT_BUSINESS_TIMEZONE, eveningUtcDate)).toBe("2026-05-27");

    const saved = await apiPost("/api/attendance/override", "tok_owner_alpha", {
      employeeId: "emp_jean",
      date: "2026-05-28",
      checkIn: "08:20",
      checkOut: "17:20",
      status: "LATE",
      reason: "Retard justifié transport public, heures rattrapées le soir"
    });
    expect(saved.status).toBe(200);

    // Simulate full page reload -> fresh GET /api/attendance/record reads persisted Firestore state
    const reloaded = await apiGet(
      "/api/attendance/record?employeeId=emp_jean&date=2026-05-28",
      "tok_owner_alpha"
    );
    expect(reloaded.status).toBe(200);
    expect(reloaded.json.exists).toBe(true);
    expect(reloaded.json.record.checkIn).toBe("08:20:00");
    expect(reloaded.json.record.checkOut).toBe("17:20:00");
    expect(reloaded.json.record.realHours).toBe(9);
    expect(reloaded.json.record.status).toBe("LATE");
    expect(reloaded.json.record.overrideReason).toBe(
      "Retard justifié transport public, heures rattrapées le soir"
    );
  });
});
