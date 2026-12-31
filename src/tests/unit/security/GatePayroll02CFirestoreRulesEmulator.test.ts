// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import {
  initializeTestEnvironment,
  RulesTestEnvironment,
  assertSucceeds,
  assertFails
} from "@firebase/rules-unit-testing";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  setDoc,
  updateDoc,
  deleteDoc
} from "firebase/firestore";

const PROJECT_ID = "demo-finopsht-emulator";

function resolveEmulatorHost(): { host: string; port: number } {
  const raw = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8088").trim();
  const idx = raw.lastIndexOf(":");
  if (idx > 0) {
    const host = raw.slice(0, idx);
    const port = Number(raw.slice(idx + 1));
    if (host && Number.isFinite(port) && port > 0) {
      return { host, port };
    }
  }
  return { host: "127.0.0.1", port: 8088 };
}

describe("GATE PAYROLL-02C-B — Firestore Rules Payroll Security Hardening (Real Emulator)", () => {
  let testEnv: RulesTestEnvironment;

  const BIZ_A = "biz_a";
  const BIZ_B = "biz_b";

  const ctx = (uid: string, role: string, biz: string, extra: Record<string, any> = {}) =>
    testEnv.authenticatedContext(uid, {
      role,
      business_id: biz,
      businessId: biz,
      email_verified: true,
      ...extra
    }).firestore();

  beforeAll(async () => {
    expect(process.env.FINOPS_EMULATOR_ONLY).toBe("true");
    const rulesPath = path.resolve(process.cwd(), "firestore.rules");
    const rules = fs.readFileSync(rulesPath, "utf-8");
    const { host, port } = resolveEmulatorHost();
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { rules, host, port }
    });
  }, 60000);

  afterAll(async () => {
    if (testEnv) await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
      const db = adminCtx.firestore();

      // Seed Tenant A payroll documents
      await setDoc(doc(db, "payroll_cycles", "cyc_draft_a"), {
        business_id: BIZ_A,
        status: "DRAFT",
        startDate: "2026-12-01",
        endDate: "2026-12-15",
        createdBy: "u_owner_a",
        generated_by: "u_owner_a",
        currency: "HTG"
      });
      await setDoc(doc(db, "payroll_cycles", "cyc_sealed_a"), {
        business_id: BIZ_A,
        status: "SEALED",
        startDate: "2026-11-01",
        endDate: "2026-11-15",
        createdBy: "u_hr_a",
        generated_by: "u_hr_a",
        sealedByUid: "u_owner_a",
        currency: "HTG"
      });
      await setDoc(doc(db, "payroll_cycles", "cyc_paid_a"), {
        business_id: BIZ_A,
        status: "PAID",
        startDate: "2026-10-01",
        endDate: "2026-10-15",
        createdBy: "u_hr_a",
        generated_by: "u_hr_a",
        currency: "HTG"
      });
      await setDoc(doc(db, "businesses", BIZ_A, "payroll_cycles", "sub_cyc_a"), {
        business_id: BIZ_A,
        status: "DRAFT"
      });
      await setDoc(doc(db, "payroll_records", "rec_draft_a"), {
        business_id: BIZ_A,
        payroll_cycle_id: "cyc_draft_a",
        employeeId: "emp_1",
        firebase_uid: "u_emp1_a",
        status: "DRAFT",
        net_salary_cents: 1500000
      });
      await setDoc(doc(db, "payroll_records", "rec_other_a"), {
        business_id: BIZ_A,
        payroll_cycle_id: "cyc_draft_a",
        employeeId: "emp_2",
        firebase_uid: "u_emp2_a",
        status: "DRAFT",
        net_salary_cents: 2500000
      });
      await setDoc(doc(db, "payslips", "ps_emp1_a"), {
        business_id: BIZ_A,
        payroll_cycle_id: "cyc_sealed_a",
        employeeId: "emp_1",
        firebase_uid: "u_emp1_a",
        status: "SEALED",
        net_salary_cents: 1500000
      });
      await setDoc(doc(db, "payroll_cycle_archives", "arch_a"), {
        business_id: BIZ_A,
        cycleId: "cyc_sealed_a",
        archivedAt: "2026-11-16T00:00:00Z"
      });
      await setDoc(doc(db, "employee_receivables", "erc_emp1_a"), {
        business_id: BIZ_A,
        employeeId: "emp_1",
        firebase_uid: "u_emp1_a",
        status: "PROPOSED",
        outstandingAmount: 5000
      });
      await setDoc(doc(db, "employee_receivables", "erc_emp2_a"), {
        business_id: BIZ_A,
        employeeId: "emp_2",
        firebase_uid: "u_emp2_a",
        status: "APPROVED",
        outstandingAmount: 8000
      });
      await setDoc(doc(db, "salary_structures", "ss_emp2_a"), {
        business_id: BIZ_A,
        employee_id: "emp_2",
        base_salary_cents: 3000000
      });
      await setDoc(doc(db, "payroll_profiles", "pp_emp1_a"), {
        business_id: BIZ_A,
        employeeId: "emp_1",
        firebase_uid: "u_emp1_a",
        taxExempt: false
      });
      await setDoc(doc(db, "payroll_profiles", "pp_emp2_a"), {
        business_id: BIZ_A,
        employeeId: "emp_2",
        firebase_uid: "u_emp2_a",
        taxExempt: false
      });
      await setDoc(doc(db, "payroll_policies", "pol_a"), {
        business_id: BIZ_A,
        onaEmployeeRate: 0.06
      });
      await setDoc(doc(db, "payroll_input_snapshots", "snap_a"), {
        business_id: BIZ_A,
        cycleId: "cyc_draft_a"
      });
      await setDoc(doc(db, "payroll_inputs_snapshots", "snaps_a"), {
        business_id: BIZ_A,
        cycleId: "cyc_draft_a"
      });

      // Seed Tenant B documents for cross-tenant hijack & isolation tests
      await setDoc(doc(db, "salary_structures", "ss_b"), { business_id: BIZ_B, employee_id: "emp_b", base_salary_cents: 5000000 });
      await setDoc(doc(db, "payroll_profiles", "pp_b"), { business_id: BIZ_B, employeeId: "emp_b" });
      await setDoc(doc(db, "payroll_policies", "pol_b"), { business_id: BIZ_B, onaEmployeeRate: 0.06 });
      await setDoc(doc(db, "payroll_input_snapshots", "snap_b"), { business_id: BIZ_B, cycleId: "cyc_b" });
      await setDoc(doc(db, "payroll_inputs_snapshots", "snaps_b"), { business_id: BIZ_B, cycleId: "cyc_b" });
      await setDoc(doc(db, "payroll_cycle_archives", "arch_b"), { business_id: BIZ_B, cycleId: "cyc_b" });
    });
  });

  describe("1. Mandatory Negative Security Tests (20 Attack Vectors -> ALL DENY)", () => {
    it("1-4. Blocks Client SDK status injection: SEALED (OWNER), PAID (ADMIN), REVERSED (MANAGER), and lowercase bypasses (sealed/paid)", async () => {
      const ownerDb = ctx("u_owner_a", "OWNER", BIZ_A);
      const adminDb = ctx("u_admin_a", "ADMIN", BIZ_A);
      const mgrDb = ctx("u_mgr_a", "MANAGER", BIZ_A);

      // 1. OWNER injects status: SEALED
      await assertFails(updateDoc(doc(ownerDb, "payroll_cycles", "cyc_draft_a"), { status: "SEALED" }));
      await assertFails(setDoc(doc(ownerDb, "payroll_cycles", "cyc_new_seal"), {
        business_id: BIZ_A, status: "SEALED", createdBy: "u_owner_a", generated_by: "u_owner_a"
      }));

      // 2. ADMIN injects status: PAID
      await assertFails(updateDoc(doc(adminDb, "payroll_cycles", "cyc_draft_a"), { status: "PAID" }));
      await assertFails(setDoc(doc(adminDb, "payroll_records", "rec_forged_paid"), {
        business_id: BIZ_A, payroll_cycle_id: "cyc_draft_a", status: "PAID"
      }));

      // 3. MANAGER injects status: REVERSED
      await assertFails(updateDoc(doc(mgrDb, "payroll_cycles", "cyc_draft_a"), { status: "REVERSED" }));

      // 4. Lowercase bypasses (sealed, paid)
      await assertFails(updateDoc(doc(ownerDb, "payroll_cycles", "cyc_draft_a"), { status: "sealed" }));
      await assertFails(updateDoc(doc(adminDb, "payroll_records", "rec_draft_a"), { status: "paid" }));
    });

    it("5-9. Enforces SEALED/PAID immutability, freezes createdBy/generated_by, and blocks physical cycle delete", async () => {
      const ownerDb = ctx("u_owner_a", "OWNER", BIZ_A);
      const mgrDb = ctx("u_mgr_a", "MANAGER", BIZ_A);

      // 5. Modify SEALED cycle
      await assertFails(updateDoc(doc(ownerDb, "payroll_cycles", "cyc_sealed_a"), { cycleName: "Tampered" }));
      // 6. Modify PAID cycle
      await assertFails(updateDoc(doc(ownerDb, "payroll_cycles", "cyc_paid_a"), { cycleName: "Tampered" }));
      // 7. Mutate createdBy
      await assertFails(updateDoc(doc(ownerDb, "payroll_cycles", "cyc_draft_a"), { createdBy: "u_other" }));
      // 8. Mutate generated_by
      await assertFails(updateDoc(doc(ownerDb, "payroll_cycles", "cyc_draft_a"), { generated_by: "u_other" }));
      // 9. Delete historical / draft cycle physically
      await assertFails(deleteDoc(doc(ownerDb, "payroll_cycles", "cyc_sealed_a")));
      await assertFails(deleteDoc(doc(mgrDb, "payroll_cycles", "cyc_draft_a")));
    });

    it("10-11. Blocks cross-tenant overwrite/hijack on all 6 payroll collections and tenant_id re-homing on payroll_records", async () => {
      const mgrA = ctx("u_mgr_a", "MANAGER", BIZ_A);
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);

      // 10. Cross-tenant hijack on 6 collections
      await assertFails(setDoc(doc(mgrA, "salary_structures", "ss_b"), { business_id: BIZ_A, base_salary_cents: 1 }));
      await assertFails(setDoc(doc(mgrA, "payroll_profiles", "pp_b"), { business_id: BIZ_A, taxExempt: true }));
      await assertFails(setDoc(doc(mgrA, "payroll_policies", "pol_b"), { business_id: BIZ_A, onaEmployeeRate: 0 }));
      await assertFails(setDoc(doc(mgrA, "payroll_input_snapshots", "snap_b"), { business_id: BIZ_A }));
      await assertFails(setDoc(doc(mgrA, "payroll_inputs_snapshots", "snaps_b"), { business_id: BIZ_A }));
      await assertFails(setDoc(doc(mgrA, "payroll_cycle_archives", "arch_b"), { business_id: BIZ_A }));

      // 11. Re-homing payroll_records via tenant_id
      await assertFails(setDoc(doc(ownerA, "payroll_records", "rec_draft_a"), { tenant_id: BIZ_B, status: "DRAFT" }));
    });

    it("12-15. Blocks EMPLOYEE & AUDITOR from mutating employee_receivables and creating/deleting payroll_cycle_archives", async () => {
      const empDb = ctx("u_emp1_a", "EMPLOYEE", BIZ_A, { employeeId: "emp_1" });
      const audDb = ctx("u_aud_a", "AUDITOR", BIZ_A);

      // 12. EMPLOYEE mutates employee_receivables
      await assertFails(updateDoc(doc(empDb, "employee_receivables", "erc_emp1_a"), { status: "PAID", outstandingAmount: 0 }));
      await assertFails(setDoc(doc(empDb, "employee_receivables", "erc_fake"), { business_id: BIZ_A, status: "APPROVED" }));
      // 13. AUDITOR mutates employee_receivables
      await assertFails(updateDoc(doc(audDb, "employee_receivables", "erc_emp1_a"), { status: "PAID" }));
      // 14. EMPLOYEE deletes archive
      await assertFails(deleteDoc(doc(empDb, "payroll_cycle_archives", "arch_a")));
      // 15. EMPLOYEE creates archive
      await assertFails(setDoc(doc(empDb, "payroll_cycle_archives", "arch_fake"), { business_id: BIZ_A }));
    });

    it("16-20. Blocks EMPLOYEE from reading colleague salary/profile/wildcard cycles, and blocks cross-tenant reads on policies & snapshots", async () => {
      const empDb = ctx("u_emp1_a", "EMPLOYEE", BIZ_A, { employeeId: "emp_1" });
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);

      // 16. EMPLOYEE reads colleague salary_structures
      await assertFails(getDoc(doc(empDb, "salary_structures", "ss_emp2_a")));
      // 17. EMPLOYEE reads colleague payroll_profiles & colleague employee_receivables
      await assertFails(getDoc(doc(empDb, "payroll_profiles", "pp_emp2_a")));
      await assertFails(getDoc(doc(empDb, "employee_receivables", "erc_emp2_a")));
      // 18. EMPLOYEE reads businesses/*/payroll_cycles via wildcard
      await assertFails(getDoc(doc(empDb, "businesses", BIZ_A, "payroll_cycles", "sub_cyc_a")));
      // 19. Cross-tenant read on payroll_policies
      await assertFails(getDoc(doc(ownerA, "payroll_policies", "pol_b")));
      // 20. Cross-tenant read on payroll_input_snapshots
      await assertFails(getDoc(doc(ownerA, "payroll_input_snapshots", "snap_b")));
    });
  });

  describe("2. Mandatory Positive Workflows & 9-Role Matrix Verification", () => {
    it("Allows EMPLOYEE to read own payslip, own payroll_profile, and own employee_receivable", async () => {
      const empDb = ctx("u_emp1_a", "EMPLOYEE", BIZ_A, { employeeId: "emp_1" });

      await assertSucceeds(getDoc(doc(empDb, "payslips", "ps_emp1_a")));
      await assertSucceeds(getDoc(doc(empDb, "payroll_profiles", "pp_emp1_a")));
      await assertSucceeds(getDoc(doc(empDb, "employee_receivables", "erc_emp1_a")));
    });

    it("Allows PAYROLL_MANAGER and HR_PAYROLL to read and update DRAFT cycles, denies direct Client SDK cycle create (R3-B), and NEVER allows seal", async () => {
      for (const [uid, role] of [["u_pm_a", "PAYROLL_MANAGER"], ["u_hr_a", "HR_PAYROLL"]] as const) {
        const db = ctx(uid, role, BIZ_A);
        await assertSucceeds(getDoc(doc(db, "payroll_cycles", "cyc_draft_a")));
        await assertSucceeds(getDoc(doc(db, "payroll_records", "rec_other_a")));
        // R3-B: Direct Client SDK create on payroll_cycles is strictly denied (must use POST /api/payroll/cycles)
        await assertFails(setDoc(doc(db, "payroll_cycles", `cyc_new_${role}`), {
          business_id: BIZ_A,
          status: "DRAFT",
          createdBy: uid,
          generated_by: uid,
          startDate: "2026-12-16",
          endDate: "2026-12-31"
        }));
        // Authorized DRAFT update succeeds, while status injection to SEALED is denied
        await assertSucceeds(updateDoc(doc(db, "payroll_cycles", "cyc_draft_a"), { label: `Updated by ${role}` }));
        await assertFails(updateDoc(doc(db, "payroll_cycles", "cyc_draft_a"), { status: "SEALED" }));
      }
    });

    it("Enforces read-only for ACCOUNTANT & AUDITOR and blocks direct client sealing even for SUPER_ADMIN", async () => {
      const accDb = ctx("u_acc_a", "ACCOUNTANT", BIZ_A);
      const audDb = ctx("u_aud_a", "AUDITOR", BIZ_A);
      const saDb = ctx("u_sa", "SUPER_ADMIN", "platform", { is_super_admin: true });

      await assertSucceeds(getDoc(doc(accDb, "payroll_cycles", "cyc_sealed_a")));
      await assertFails(updateDoc(doc(accDb, "payroll_cycles", "cyc_draft_a"), { status: "CALCULATED" }));

      await assertSucceeds(getDoc(doc(audDb, "payroll_cycles", "cyc_sealed_a")));
      await assertFails(updateDoc(doc(audDb, "payroll_cycles", "cyc_draft_a"), { status: "CALCULATED" }));

      // Even SUPER_ADMIN cannot inject SEALED via Client SDK (must use audited Admin SDK endpoint)
      await assertFails(updateDoc(doc(saDb, "payroll_cycles", "cyc_draft_a"), { status: "SEALED" }));
    });
  });

  describe("3. PAYROLL-02C-R — Extended Hardening Vectors (P0-C1, P0-C2, P1-C3, P1-C4, P1-C5)", () => {
    it("P0-C1: Blocks status injection (APPLIED/SEALED/PAID/non-string) on payroll_deductions, payroll_bonuses, salary_advances while allowing DRAFT CRUD", async () => {
      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        const adb = adminCtx.firestore();
        for (const col of ["payroll_deductions", "payroll_bonuses", "salary_advances"]) {
          await setDoc(doc(adb, col, "draft_a"), { business_id: BIZ_A, employeeId: "emp_1", status: "DRAFT", amount: 500 });
          await setDoc(doc(adb, col, "applied_a"), { business_id: BIZ_A, employeeId: "emp_1", status: "APPLIED", amount: 500 });
        }
      });

      const pmDb = ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A);
      const hrDb = ctx("u_hr_a", "HR_PAYROLL", BIZ_A);
      const ownerB = ctx("u_owner_b", "OWNER", BIZ_B);

      for (const col of ["payroll_deductions", "payroll_bonuses", "salary_advances"]) {
        // Authorized: PAYROLL_MANAGER creates & updates DRAFT
        await assertSucceeds(setDoc(doc(pmDb, col, "new_draft_pm"), { business_id: BIZ_A, employeeId: "emp_1", status: "DRAFT", amount: 300 }));
        await assertSucceeds(updateDoc(doc(hrDb, col, "draft_a"), { amount: 600 }));

        // Forbidden: creating directly as APPLIED, SEALED, or non-string status (123 / null)
        await assertFails(setDoc(doc(pmDb, col, "bad_applied"), { business_id: BIZ_A, status: "APPLIED", amount: 100 }));
        await assertFails(setDoc(doc(pmDb, col, "bad_sealed"), { business_id: BIZ_A, status: "SEALED", amount: 100 }));
        await assertFails(setDoc(doc(pmDb, col, "bad_num"), { business_id: BIZ_A, status: 123, amount: 100 }));
        await assertFails(setDoc(doc(pmDb, col, "bad_null"), { business_id: BIZ_A, status: null, amount: 100 }));

        // Forbidden: updating DRAFT -> APPLIED / SEALED / PAID / LOCKED or mutating APPLIED doc
        await assertFails(updateDoc(doc(pmDb, col, "draft_a"), { status: "APPLIED" }));
        await assertFails(updateDoc(doc(pmDb, col, "draft_a"), { status: "SEALED" }));
        await assertFails(updateDoc(doc(pmDb, col, "applied_a"), { amount: 999 }));
        await assertFails(deleteDoc(doc(pmDb, col, "applied_a")));

        // Forbidden: cross-tenant re-homing
        await assertFails(updateDoc(doc(ownerB, col, "draft_a"), { business_id: BIZ_B }));
      }
    });

    it("P0-C2: Secures businesses/{b}/payroll_input_snapshots & payroll_inputs_snapshots (read/create allowed for Maker, update/delete & EMPLOYEE denied)", async () => {
      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        const adb = adminCtx.firestore();
        await setDoc(doc(adb, "businesses", BIZ_A, "payroll_input_snapshots", "s1"), { business_id: BIZ_A, cycleId: "cyc_draft_a" });
        await setDoc(doc(adb, "businesses", BIZ_A, "payroll_inputs_snapshots", "s2"), { business_id: BIZ_A, cycleId: "cyc_draft_a" });
      });

      const pmDb = ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A);
      const hrDb = ctx("u_hr_a", "HR_PAYROLL", BIZ_A);
      const empDb = ctx("u_emp1_a", "EMPLOYEE", BIZ_A, { employeeId: "emp_1" });
      const ownerB = ctx("u_owner_b", "OWNER", BIZ_B);

      for (const sub of ["payroll_input_snapshots", "payroll_inputs_snapshots"]) {
        const existingId = sub === "payroll_input_snapshots" ? "s1" : "s2";
        // Authorized reads & immutable creates
        await assertSucceeds(getDoc(doc(pmDb, "businesses", BIZ_A, sub, existingId)));
        await assertSucceeds(setDoc(doc(hrDb, "businesses", BIZ_A, sub, "s_new"), { business_id: BIZ_A, cycleId: "cyc_draft_a" }));

        // Forbidden: update, delete, EMPLOYEE read, cross-tenant read
        await assertFails(updateDoc(doc(pmDb, "businesses", BIZ_A, sub, existingId), { tampered: true }));
        await assertFails(deleteDoc(doc(pmDb, "businesses", BIZ_A, sub, existingId)));
        await assertFails(getDoc(doc(empDb, "businesses", BIZ_A, sub, existingId)));
        await assertFails(getDoc(doc(ownerB, "businesses", BIZ_A, sub, existingId)));
      }
    });

    it("P1-C3: Enforces email_verified, tenant scoping on employees/businesses/*/employees, compensation_models, role_profiles, and getDocs (list)", async () => {
      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        const adb = adminCtx.firestore();
        await setDoc(doc(adb, "employees", "emp_1"), {
          business_id: BIZ_A,
          email: "emp1@biz-a.ht",
          baseSalary: 25000
        });
        await setDoc(doc(adb, "businesses", BIZ_A, "employees", "emp_1"), {
          business_id: BIZ_A,
          baseSalary: 25000
        });
        await setDoc(doc(adb, "compensation_models", "cm_a"), { business_id: BIZ_A, name: "Executive" });
        await setDoc(doc(adb, "role_profiles", "rp_a"), { business_id: BIZ_A, name: "Teller" });
      });

      const unverifiedEmp = ctx("u_unver", "EMPLOYEE", BIZ_A, { email: "emp1@biz-a.ht", email_verified: false });
      const crossTenantEmp = ctx("u_emp_b", "EMPLOYEE", BIZ_B, { employeeId: "emp_1", email: "emp1@biz-a.ht", email_verified: true });
      const verifiedEmpA = ctx("u_emp1_a", "EMPLOYEE", BIZ_A, { employeeId: "emp_1", email: "emp1@biz-a.ht", email_verified: true });
      const pmDb = ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A);
      const ownerB = ctx("u_owner_b", "OWNER", BIZ_B);

      // email_verified: false cannot read /employees/emp_1 by email match
      await assertFails(getDoc(doc(unverifiedEmp, "employees", "emp_1")));
      // Cross-tenant user with same employeeId/email cannot read /employees/emp_1 or businesses/biz_a/employees/emp_1
      await assertFails(getDoc(doc(crossTenantEmp, "employees", "emp_1")));
      await assertFails(getDoc(doc(crossTenantEmp, "businesses", BIZ_A, "employees", "emp_1")));
      // Authorized same-tenant employee reads own doc
      await assertSucceeds(getDoc(doc(verifiedEmpA, "employees", "emp_1")));
      await assertSucceeds(getDoc(doc(verifiedEmpA, "businesses", BIZ_A, "employees", "emp_1")));

      // compensation_models: EMPLOYEE denied read, OWNER_B denied cross-tenant write, PAYROLL_MANAGER allowed
      await assertFails(getDoc(doc(verifiedEmpA, "compensation_models", "cm_a")));
      await assertFails(updateDoc(doc(ownerB, "compensation_models", "cm_a"), { business_id: BIZ_B }));
      await assertSucceeds(getDoc(doc(pmDb, "compensation_models", "cm_a")));
      await assertSucceeds(updateDoc(doc(pmDb, "compensation_models", "cm_a"), { name: "Updated Exec" }));

      // role_profiles: cross-tenant hijack denied
      await assertFails(updateDoc(doc(ownerB, "role_profiles", "rp_a"), { business_id: BIZ_B }));

      // list (getDocs) verification: PAYROLL_MANAGER can list tenant payroll_cycles; EMPLOYEE cannot list tenant payroll_cycles
      await assertSucceeds(getDocs(query(collection(pmDb, "payroll_cycles"), where("business_id", "==", BIZ_A))));
      await assertFails(getDocs(query(collection(verifiedEmpA, "payroll_cycles"), where("business_id", "==", BIZ_A))));
    });

    it("P1-C4 & P1-C5: Allows PAYROLL_MANAGER/HR_PAYROLL on salary_structures/payroll_profiles, blocks pre-filled seal*/paid*/reversed* on create, and locks ledger_reference_locks", async () => {
      const pmDb = ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A);
      const hrDb = ctx("u_hr_a", "HR_PAYROLL", BIZ_A);
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);

      // P1-C4: PAYROLL_MANAGER & HR_PAYROLL can manage draft salary_structures and payroll_profiles
      await assertSucceeds(setDoc(doc(pmDb, "salary_structures", "ss_new_pm"), { business_id: BIZ_A, baseSalary: 18000 }));
      await assertSucceeds(setDoc(doc(hrDb, "payroll_profiles", "pp_new_hr"), { business_id: BIZ_A, employeeId: "emp_3" }));

      // P1-C5: Pre-filled sealed*/paid*/reversed* fields on create are rejected on payroll_cycles & payroll_records
      await assertFails(setDoc(doc(ownerA, "payroll_cycles", "cyc_forged_seal"), {
        business_id: BIZ_A,
        status: "DRAFT",
        createdBy: "u_owner_a",
        generated_by: "u_owner_a",
        sealSignature: "forged_sig"
      }));
      await assertFails(setDoc(doc(ownerA, "payroll_cycles", "cyc_forged_paid"), {
        business_id: BIZ_A,
        status: "DRAFT",
        createdBy: "u_owner_a",
        generated_by: "u_owner_a",
        paidAt: "2026-06-30T00:00:00Z"
      }));
      await assertFails(setDoc(doc(ownerA, "payroll_records", "rec_forged_rev"), {
        business_id: BIZ_A,
        payroll_cycle_id: "cyc_draft_a",
        status: "DRAFT",
        reversedAt: "2026-06-30T00:00:00Z"
      }));

      // ledger_reference_locks: Client SDK read & write strictly denied
      await assertFails(getDoc(doc(ownerA, "ledger_reference_locks", "PAYROLL_PERIOD_DAY__biz_a__HTG__2026-06-01")));
      await assertFails(setDoc(doc(ownerA, "ledger_reference_locks", "PAYROLL_PERIOD_DAY__biz_a__HTG__2026-06-01"), {
        business_id: BIZ_A,
        status: "RELEASED"
      }));
    });
  });

  describe("4. PAYROLL-02C-R2 — Fail-Closed SuperAdmin, Strict Status Allowlist, 6th Tenant Pair, MANAGER RBAC & Business Settings", () => {
    it("D1: Denies hardcoded SUPER_ADMIN email when email_verified is absent or false", async () => {
      const noClaimAdmin = testEnv.authenticatedContext("u_sa_noclaim", {
        email: "admin@finops.com"
      }).firestore();
      const falseClaimAdmin = testEnv.authenticatedContext("u_sa_false", {
        email: "admin@finops.com",
        email_verified: false
      }).firestore();
      const verifiedAdmin = testEnv.authenticatedContext("u_sa_ok", {
        email: "admin@finops.com",
        email_verified: true
      }).firestore();

      await assertFails(getDoc(doc(noClaimAdmin, "payroll_cycles", "cyc_sealed_a")));
      await assertFails(getDoc(doc(falseClaimAdmin, "payroll_cycles", "cyc_sealed_a")));
      await assertSucceeds(getDoc(doc(verifiedAdmin, "payroll_cycles", "cyc_sealed_a")));
    });

    it("D2 & D5: Blocks whitespace/unlisted status bypasses ('SEALED ', ' PAID', 'APPROVED', 'POSTED') and approved*/validated* fields on create/update", async () => {
      const pmDb = ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A);
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);

      for (const badStatus of ["SEALED ", " PAID", "APPROVED", "POSTED", "SEALING", "CLOSED"]) {
        await assertFails(setDoc(doc(pmDb, "payroll_cycles", `cyc_bad_${badStatus.trim()}`), {
          business_id: BIZ_A,
          status: badStatus,
          createdBy: "u_pm_a",
          generated_by: "u_pm_a"
        }));
        await assertFails(setDoc(doc(pmDb, "payroll_deductions", `ded_bad_${badStatus.trim()}`), {
          business_id: BIZ_A,
          status: badStatus,
          amount: 100
        }));
      }

      // D5: approvedBy / appliedAt / validatedAt / sealHash rejected on create
      await assertFails(setDoc(doc(ownerA, "payroll_deductions", "ded_forged_app"), {
        business_id: BIZ_A,
        status: "DRAFT",
        approvedBy: "u_owner_a",
        amount: 100
      }));
      await assertFails(setDoc(doc(ownerA, "payroll_cycles", "cyc_forged_val"), {
        business_id: BIZ_A,
        status: "DRAFT",
        createdBy: "u_owner_a",
        generated_by: "u_owner_a",
        validatedAt: "2026-06-30T00:00:00Z"
      }));
    });

    it("D3 & D4: Blocks tenant_id vs tenantId mismatch (6th pair) and blocks MANAGER from all Payroll writes (aligned with PAYROLL_RBAC_MATRIX)", async () => {
      const pmDb = ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A);
      const mgrDb = ctx("u_mgr_a", "MANAGER", BIZ_A);

      // D3: 6th pairwise check (tenant_id != tenantId)
      await assertFails(setDoc(doc(pmDb, "payroll_cycles", "cyc_pair6"), {
        tenant_id: BIZ_A,
        tenantId: BIZ_B,
        status: "DRAFT",
        createdBy: "u_pm_a",
        generated_by: "u_pm_a"
      }));

      // D4: MANAGER can read, but CANNOT create/update payroll_cycles, payroll_records, salary_structures, payroll_deductions
      await assertSucceeds(getDoc(doc(mgrDb, "payroll_cycles", "cyc_draft_a")));
      await assertFails(setDoc(doc(mgrDb, "payroll_cycles", "cyc_mgr_new"), {
        business_id: BIZ_A,
        status: "DRAFT",
        createdBy: "u_mgr_a",
        generated_by: "u_mgr_a"
      }));
      await assertFails(setDoc(doc(mgrDb, "salary_structures", "ss_mgr_new"), {
        business_id: BIZ_A,
        baseSalary: 12000
      }));
      await assertFails(setDoc(doc(mgrDb, "payroll_deductions", "ded_mgr_new"), {
        business_id: BIZ_A,
        status: "DRAFT",
        amount: 500
      }));
    });

    it("D6 & C3: Blocks cross-tenant self-update on /employees, SUPERVISOR reading /employees, unverified /invitations, and tax fields on business_settings", async () => {
      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        const adb = adminCtx.firestore();
        await setDoc(doc(adb, "employees", "emp_1"), {
          business_id: BIZ_A,
          email: "emp1@biz-a.ht",
          baseSalary: 25000
        });
        await setDoc(doc(adb, "invitations", "inv_a"), {
          business_id: BIZ_A,
          email: "invitee@biz-a.ht",
          status: "PENDING"
        });
        await setDoc(doc(adb, "business_settings", BIZ_A), {
          business_id: BIZ_A,
          companyName: "Biz A"
        });
      });

      const crossTenantEmp = ctx("u_emp_b", "EMPLOYEE", BIZ_B, { employeeId: "emp_1", email: "emp1@biz-a.ht", email_verified: true });
      const supA = ctx("u_sup_a", "SUPERVISOR", BIZ_A);
      const unverifiedInvitee = ctx("u_inv_unver", "EMPLOYEE", BIZ_B, { email: "invitee@biz-a.ht", email_verified: false });
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);

      // Cross-tenant self-update on /employees/emp_1 denied
      await assertFails(updateDoc(doc(crossTenantEmp, "employees", "emp_1"), { phone: "509-0000" }));
      // SUPERVISOR denied reading /employees/emp_1 (salary/PII protection)
      await assertFails(getDoc(doc(supA, "employees", "emp_1")));
      // Unverified email denied reading /invitations/inv_a
      await assertFails(getDoc(doc(unverifiedInvitee, "invitations", "inv_a")));
      // C3: business_settings blocks client writes to enable_social_taxes / enableTaxes / payroll / enableSurvivalFloor
      await assertFails(updateDoc(doc(ownerA, "business_settings", BIZ_A), { enable_social_taxes: false }));
      await assertFails(updateDoc(doc(ownerA, "business_settings", BIZ_A), { enableTaxes: false }));
      await assertFails(updateDoc(doc(ownerA, "business_settings", BIZ_A), { payroll: { enableTaxes: false } }));
      await assertFails(updateDoc(doc(ownerA, "business_settings", BIZ_A), { enableSurvivalFloor: true }));
      // Non-tax business setting update still succeeds
      await assertSucceeds(updateDoc(doc(ownerA, "business_settings", BIZ_A), { companyName: "Biz A Updated" }));
    });
  });

  describe("5. PAYROLL-02C-R3 — Server-Only Cycle Creation & Authoritative Snapshot Anti-Forgery", () => {
    it("R3-B: Blocks ALL direct Client SDK payroll_cycles creations (OWNER, ADMIN, PAYROLL_MANAGER, MANAGER, SUPER_ADMIN, foreign tenant)", async () => {
      const actors = [
        ctx("u_owner_a", "OWNER", BIZ_A),
        ctx("u_admin_a", "ADMIN", BIZ_A),
        ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A),
        ctx("u_mgr_a", "MANAGER", BIZ_A),
        ctx("u_sa", "SUPER_ADMIN", "platform", { is_super_admin: true }),
        ctx("u_owner_b", "OWNER", BIZ_B),
      ];
      for (let i = 0; i < actors.length; i++) {
        await assertFails(setDoc(doc(actors[i], "payroll_cycles", `cyc_direct_${i}`), {
          business_id: BIZ_A,
          status: "DRAFT",
          createdBy: `u_${i}`,
          generated_by: `u_${i}`,
          startDate: "2026-11-01",
          endDate: "2026-11-15"
        }));
      }
    });

    it("R3-D: Blocks Client SDK from forging authoritative=true or source=SERVER_ADMIN_SDK on payroll_input_snapshots", async () => {
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);
      const pmDb = ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A);

      await assertFails(setDoc(doc(ownerA, "payroll_input_snapshots", "snap_biz_a_cyc_draft_a"), {
        business_id: BIZ_A,
        payroll_cycle_id: "cyc_draft_a",
        authoritative: true,
        source: "SERVER_ADMIN_SDK",
        integrityHash: "forged"
      }));
      await assertFails(setDoc(doc(pmDb, "payroll_input_snapshots", "snap_forged_src"), {
        business_id: BIZ_A,
        payroll_cycle_id: "cyc_draft_a",
        authoritative: false,
        source: "SERVER_ADMIN_SDK"
      }));
      await assertFails(setDoc(doc(ownerA, "businesses", BIZ_A, "payroll_input_snapshots", "snap_sub_forged"), {
        business_id: BIZ_A,
        authoritative: true
      }));
      // Non-authoritative client preview create still succeeds
      await assertSucceeds(setDoc(doc(pmDb, "payroll_input_snapshots", "preview_ok_1"), {
        business_id: BIZ_A,
        payroll_cycle_id: "cyc_draft_a",
        authoritative: false,
        source: "CLIENT_PREVIEW"
      }));
    });
  });

  describe("6. PAYROLL-02C-R4-A — Approval Immutability (P0-1) & Authoritative Snapshot Anti-Squatting (P0-3)", () => {
    it("R4-A1 (P0-1): Blocks ALL Client SDK create/update/delete on approval_instances & active_approval_locks and blocks MANAGER policy downgrade", async () => {
      await testEnv.withSecurityRulesDisabled(async (admin) => {
        const db = admin.firestore();
        await setDoc(doc(db, "approval_instances", "app_biz_a_1"), {
          id: "app_biz_a_1",
          business_id: BIZ_A,
          businessId: BIZ_A,
          entityType: "PAYROLL",
          entityId: "cyc_draft_a",
          status: "PENDING_APPROVAL",
          sourceHash: "valid_hash_123",
          steps: [{ id: "step_1", level: 1, roleRequired: "OWNER", status: "PENDING" }]
        });
        await setDoc(doc(db, "active_approval_locks", "lock_biz_a_1"), {
          lockId: "lock_biz_a_1",
          business_id: BIZ_A,
          entityType: "PAYROLL",
          entityId: "cyc_draft_a",
          status: "PENDING_APPROVAL"
        });
      });

      const empA = ctx("u_emp_a", "EMPLOYEE", BIZ_A);
      const tellerA = ctx("u_jt_a", "JUNIOR_TELLER", BIZ_A);
      const mgrA = ctx("u_mgr_a", "MANAGER", BIZ_A);
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);
      const ownerB = ctx("u_owner_b", "OWNER", BIZ_B);

      // EMPLOYEE cannot create, update, or delete approval_instances or locks
      await assertFails(setDoc(doc(empA, "approval_instances", "app_forged_emp"), {
        business_id: BIZ_A, status: "APPROVED", steps: [{ status: "APPROVED", actedBy: "u_owner_a", actedByRole: "OWNER" }]
      }));
      await assertFails(updateDoc(doc(empA, "approval_instances", "app_biz_a_1"), {
        status: "APPROVED", sourceHash: ""
      }));
      await assertFails(deleteDoc(doc(empA, "approval_instances", "app_biz_a_1")));
      await assertFails(setDoc(doc(empA, "active_approval_locks", "lock_forged"), { business_id: BIZ_A, status: "RELEASED" }));

      // JUNIOR_TELLER cannot modify approval_instances or active_approval_locks
      await assertFails(updateDoc(doc(tellerA, "approval_instances", "app_biz_a_1"), { status: "EXECUTION_PENDING" }));
      await assertFails(updateDoc(doc(tellerA, "active_approval_locks", "lock_biz_a_1"), { status: "RELEASED" }));

      // OWNER cannot create, update, or delete approval_instances or active_approval_locks directly via Client SDK
      await assertFails(setDoc(doc(ownerA, "approval_instances", "app_forged_owner"), { business_id: BIZ_A, status: "APPROVED" }));
      await assertFails(updateDoc(doc(ownerA, "approval_instances", "app_biz_a_1"), { status: "APPROVED" }));
      await assertFails(deleteDoc(doc(ownerA, "approval_instances", "app_biz_a_1")));
      await assertFails(updateDoc(doc(ownerA, "active_approval_locks", "lock_biz_a_1"), { status: "RELEASED" }));
      await assertFails(deleteDoc(doc(ownerA, "active_approval_locks", "lock_biz_a_1")));

      // Tenant B cannot overwrite or read Tenant A's approval_instances or locks
      await assertFails(updateDoc(doc(ownerB, "approval_instances", "app_biz_a_1"), { business_id: BIZ_B, status: "APPROVED" }));
      await assertFails(setDoc(doc(ownerB, "approval_instances", "app_biz_a_1"), { business_id: BIZ_B, status: "APPROVED" }));
      await assertFails(getDoc(doc(ownerB, "approval_instances", "app_biz_a_1")));
      await assertFails(updateDoc(doc(ownerB, "active_approval_locks", "lock_biz_a_1"), { business_id: BIZ_B }));

      // Tenant A can still read its own server-created approval_instances
      await assertSucceeds(getDoc(doc(ownerA, "approval_instances", "app_biz_a_1")));

      // MANAGER cannot create/downgrade approval_policies; OWNER can manage own tenant policy
      await assertFails(setDoc(doc(mgrA, "approval_policies", "pol_mgr_downgrade"), {
        business_id: BIZ_A, businessId: BIZ_A, entityType: "PAYROLL", minLevels: 1, steps: []
      }));
      await assertSucceeds(setDoc(doc(ownerA, "approval_policies", "pol_owner_ok"), {
        business_id: BIZ_A, businessId: BIZ_A, entityType: "PAYROLL", minLevels: 1, steps: [{ level: 1, roleRequired: "OWNER" }]
      }));
    });

    it("R4-A3 (P0-3): Dedicated payroll_authoritative_snapshots is 100% server-only (blocks Tenant A & Tenant B squatting) and previews never block it", async () => {
      const targetSnapId = "snap_v2_deadbeef00112233445566778899aabb";
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);
      const pmA = ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A);
      const empA = ctx("u_emp_a", "EMPLOYEE", BIZ_A);
      const ownerB = ctx("u_owner_b", "OWNER", BIZ_B);
      const superAdmin = ctx("u_sa", "SUPER_ADMIN", "platform", { is_super_admin: true });

      // Neither Tenant A, Tenant B, nor SUPER_ADMIN can reserve/create/update/delete in payroll_authoritative_snapshots via Client SDK
      await assertFails(setDoc(doc(ownerA, "payroll_authoritative_snapshots", targetSnapId), {
        business_id: BIZ_A, payroll_cycle_id: "cyc_draft_a", authoritative: false, source: "CLIENT_PREVIEW"
      }));
      await assertFails(setDoc(doc(pmA, "payroll_authoritative_snapshots", targetSnapId), {
        business_id: BIZ_A, payroll_cycle_id: "cyc_draft_a", authoritative: true, source: "SERVER_ADMIN_SDK"
      }));
      await assertFails(setDoc(doc(ownerB, "payroll_authoritative_snapshots", targetSnapId), {
        business_id: BIZ_B, payroll_cycle_id: "cyc_draft_a", authoritative: false, source: "CLIENT_PREVIEW"
      }));
      await assertFails(setDoc(doc(superAdmin, "payroll_authoritative_snapshots", targetSnapId), {
        business_id: BIZ_A, payroll_cycle_id: "cyc_draft_a", authoritative: true, source: "SERVER_ADMIN_SDK"
      }));

      // A CLIENT_PREVIEW written in payroll_input_snapshots with the same cycle/ID cannot touch payroll_authoritative_snapshots
      await assertSucceeds(setDoc(doc(pmA, "payroll_input_snapshots", targetSnapId), {
        business_id: BIZ_A, payroll_cycle_id: "cyc_draft_a", authoritative: false, source: "CLIENT_PREVIEW"
      }));

      // Legacy alias payroll_inputs_snapshots also blocks forging authoritative=true / SERVER_ADMIN_SDK
      await assertFails(setDoc(doc(ownerA, "payroll_inputs_snapshots", "legacy_forged"), {
        business_id: BIZ_A, payroll_cycle_id: "cyc_draft_a", authoritative: true, source: "SERVER_ADMIN_SDK"
      }));
      await assertFails(setDoc(doc(ownerA, "businesses", BIZ_A, "payroll_inputs_snapshots", "legacy_sub_forged"), {
        business_id: BIZ_A, authoritative: true
      }));

      // Server Admin SDK creates the authoritative snapshot cleanly despite the preview
      await testEnv.withSecurityRulesDisabled(async (admin) => {
        await setDoc(doc(admin.firestore(), "payroll_authoritative_snapshots", targetSnapId), {
          id: targetSnapId,
          business_id: BIZ_A,
          businessId: BIZ_A,
          payroll_cycle_id: "cyc_draft_a",
          cycleId: "cyc_draft_a",
          hashVersion: "v2",
          integrityHash: "abc123",
          authoritative: true,
          immutable: true,
          source: "SERVER_ADMIN_SDK"
        });
      });

      // Authorized Tenant A payroll readers can read; EMPLOYEE and Tenant B are denied; ALL client updates/deletes denied
      await assertSucceeds(getDoc(doc(ownerA, "payroll_authoritative_snapshots", targetSnapId)));
      await assertSucceeds(getDoc(doc(pmA, "payroll_authoritative_snapshots", targetSnapId)));
      await assertFails(getDoc(doc(empA, "payroll_authoritative_snapshots", targetSnapId)));
      await assertFails(getDoc(doc(ownerB, "payroll_authoritative_snapshots", targetSnapId)));
      await assertFails(updateDoc(doc(ownerA, "payroll_authoritative_snapshots", targetSnapId), { integrityHash: "tampered" }));
      await assertFails(deleteDoc(doc(ownerA, "payroll_authoritative_snapshots", targetSnapId)));
    });
  });

  describe("7. PAYROLL-02C-R4-B — Cycle Field Immutability (P1-3) & Subcollection Wildcard Exclusions (R4-B8)", () => {
    it("R4-B5 (P1-3): Blocks Client SDK mutation of startDate, endDate, currency, calculatedBy, policySnapshot, and authoritativeSnapshot* on DRAFT payroll_cycles", async () => {
      const pmA = ctx("u_pm_a", "PAYROLL_MANAGER", BIZ_A);
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);

      // All protected temporal, currency, attribution, policy, and snapshot fields MUST be denied
      await assertFails(updateDoc(doc(ownerA, "payroll_cycles", "cyc_draft_a"), { startDate: "2026-10-01" }));
      await assertFails(updateDoc(doc(ownerA, "payroll_cycles", "cyc_draft_a"), { endDate: "2026-10-31" }));
      await assertFails(updateDoc(doc(ownerA, "payroll_cycles", "cyc_draft_a"), { currency: "USD" }));
      await assertFails(updateDoc(doc(ownerA, "payroll_cycles", "cyc_draft_a"), { calculatedBy: "u_other" }));
      await assertFails(updateDoc(doc(ownerA, "payroll_cycles", "cyc_draft_a"), { policySnapshot: { onaEmployeeRate: 0 } }));
      await assertFails(updateDoc(doc(ownerA, "payroll_cycles", "cyc_draft_a"), { authoritativeSnapshotId: "snap_forged" }));
      await assertFails(updateDoc(doc(ownerA, "payroll_cycles", "cyc_draft_a"), { authoritativeSnapshotHash: "hash_forged" }));
      await assertFails(updateDoc(doc(pmA, "payroll_cycles", "cyc_draft_a"), { startDate: "2026-10-01" }));

      // Legitimate non-protected DRAFT metadata update still succeeds for authorized Payroll Maker
      await assertSucceeds(updateDoc(doc(pmA, "payroll_cycles", "cyc_draft_a"), { cycleName: "Paie Draft Renommée" }));
    });

    it("R4-B8 (P2): Subcollection wildcard businesses/{b}/{sub}/{doc=**} denies read/write on payroll_authoritative_snapshots, approval_instances, active_approval_locks, approval_policies", async () => {
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);
      const mgrA = ctx("u_mgr_a", "MANAGER", BIZ_A);
      const ownerB = ctx("u_owner_b", "OWNER", BIZ_B);

      const protectedSubs = [
        "payroll_authoritative_snapshots",
        "approval_instances",
        "active_approval_locks",
        "approval_policies",
      ];

      for (const sub of protectedSubs) {
        await assertFails(setDoc(doc(ownerA, "businesses", BIZ_A, sub, "doc_1"), { business_id: BIZ_A, forged: true }));
        await assertFails(setDoc(doc(mgrA, "businesses", BIZ_A, sub, "doc_2"), { business_id: BIZ_A, forged: true }));
        await assertFails(setDoc(doc(ownerB, "businesses", BIZ_A, sub, "doc_3"), { business_id: BIZ_B, forged: true }));
        await assertFails(getDoc(doc(ownerA, "businesses", BIZ_A, sub, "doc_1")));
      }
    });
  });

  describe("8. PAYROLL-PR2 — Ledger Compatibility (5.F), Operational Config (PR1) & General Defense (5.G)", () => {
    it("5.F & PR1: preserves canReadLedgerTransaction(resource.data) on ledger_transactions and allows payroll_operational_config updates on business_settings", async () => {
      await testEnv.withSecurityRulesDisabled(async (admin) => {
        const db = admin.firestore();
        await setDoc(doc(db, "ledger_transactions", "tx_pr2_ledger_a"), {
          id: "tx_pr2_ledger_a",
          business_id: BIZ_A,
          amount: 10000,
          currency: "HTG",
          type: "PAYROLL",
          status: "POSTED",
          date: "2026-10-15",
        });
        await setDoc(doc(db, "business_settings", BIZ_A), {
          business_id: BIZ_A,
          payroll_operational_config: {
            frequency: "BIWEEKLY",
            standard_hours: 96,
            ot_rate_normal: 1.5,
            ot_rate_holiday: 2.0,
            late_penalty_cents: 0,
            absence_penalty_cents: 0,
            require_attendance_for_payroll: true,
          },
        });
      });

      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);
      const auditorA = ctx("u_auditor_a", "AUDITOR", BIZ_A);
      const ownerB = ctx("u_owner_b", "OWNER", BIZ_B);

      // Ledger reads via canReadLedgerTransaction(resource.data)
      await assertSucceeds(getDoc(doc(ownerA, "ledger_transactions", "tx_pr2_ledger_a")));
      await assertSucceeds(getDoc(doc(auditorA, "ledger_transactions", "tx_pr2_ledger_a")));
      await assertFails(getDoc(doc(ownerB, "ledger_transactions", "tx_pr2_ledger_a")));
      await assertFails(updateDoc(doc(ownerA, "ledger_transactions", "tx_pr2_ledger_a"), { amount: 0 }));
      await assertFails(deleteDoc(doc(ownerA, "ledger_transactions", "tx_pr2_ledger_a")));

      // PR1 non-financial operational config update on business_settings remains allowed for OWNER
      await assertSucceeds(
        updateDoc(doc(ownerA, "business_settings", BIZ_A), {
          payroll_operational_config: {
            frequency: "MONTHLY",
            standard_hours: 173,
            ot_rate_normal: 1.75,
            ot_rate_holiday: 2.5,
            late_penalty_cents: 25000,
            absence_penalty_cents: 50000,
            require_attendance_for_payroll: true,
          },
        })
      );
      // Foreign tenant and tax_config merge bypass remain denied
      await assertFails(
        updateDoc(doc(ownerB, "business_settings", BIZ_A), {
          payroll_operational_config: { frequency: "WEEKLY" },
        })
      );
      await assertFails(
        setDoc(doc(ownerA, "business_settings", BIZ_A), { tax_config: { onaEmployeeRate: 0 } }, { merge: true })
      );
    });

    it("5.G: enforces fail-closed defense for unauthenticated users, users without operational profile, disabled users, and merge:true bypasses", async () => {
      await testEnv.withSecurityRulesDisabled(async (admin) => {
        const db = admin.firestore();
        await setDoc(doc(db, "users", "u_disabled_a"), {
          uid: "u_disabled_a",
          role: "OWNER",
          business_id: BIZ_A,
          businessId: BIZ_A,
          status: "DISABLED",
          isActive: false,
        });
      });

      const unauth = testEnv.unauthenticatedContext().firestore();
      const noProfile = testEnv.authenticatedContext("u_no_profile_x", {
        email: "noprofile@example.com",
        email_verified: true,
      }).firestore();
      const disabledUser = testEnv.authenticatedContext("u_disabled_a", {
        role: "OWNER",
        business_id: BIZ_A,
        email: "disabled@example.com",
        email_verified: true,
      }).firestore();
      const ownerA = ctx("u_owner_a", "OWNER", BIZ_A);

      // 1. Unauthenticated denied everywhere
      await assertFails(getDoc(doc(unauth, "payroll_cycles", "cyc_draft_a")));
      await assertFails(getDoc(doc(unauth, "employee_receivables", "rec_a")));
      await assertFails(getDoc(doc(unauth, "payroll_policies", "pol_a")));
      await assertFails(getDoc(doc(unauth, "ledger_transactions", "tx_pr2_ledger_a")));
      await assertFails(setDoc(doc(unauth, "payroll_authoritative_snapshots", "snap_unauth"), { business_id: BIZ_A }));

      // 2. Authenticated user without operational profile denied
      await assertFails(getDoc(doc(noProfile, "payroll_cycles", "cyc_draft_a")));
      await assertFails(getDoc(doc(noProfile, "employee_receivables", "rec_a")));
      await assertFails(getDoc(doc(noProfile, "payroll_policies", "pol_a")));
      await assertFails(getDoc(doc(noProfile, "ledger_transactions", "tx_pr2_ledger_a")));

      // 3. Disabled user denied
      await assertFails(getDoc(doc(disabledUser, "payroll_cycles", "cyc_draft_a")));
      await assertFails(updateDoc(doc(disabledUser, "payroll_cycles", "cyc_draft_a"), { cycleName: "Hijack" }));
      await assertFails(getDoc(doc(disabledUser, "employee_receivables", "rec_a")));

      // 4. Partial write / merge:true bypass attempts denied
      await assertFails(
        setDoc(doc(ownerA, "payroll_cycles", "cyc_draft_a"), { status: "SEALED" }, { merge: true })
      );
      await assertFails(
        setDoc(doc(ownerA, "payroll_cycles", "cyc_draft_a"), { authoritativeSnapshotHash: "forged_merge" }, { merge: true })
      );
      await assertFails(
        setDoc(doc(ownerA, "employee_receivables", "rec_a"), { status: "APPROVED" }, { merge: true })
      );
      await assertFails(
        setDoc(doc(ownerA, "approval_instances", "app_merge_forged"), { business_id: BIZ_A, status: "APPROVED" }, { merge: true })
      );
      await assertFails(
        setDoc(doc(ownerA, "active_approval_locks", "lock_merge_forged"), { business_id: BIZ_A }, { merge: true })
      );
    });
  });
});
