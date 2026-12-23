import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
  RulesTestEnvironment
} from "@firebase/rules-unit-testing";
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where
} from "firebase/firestore";

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST;
const describeIfEmulator = EMULATOR_HOST ? describe : describe.skip;

function resolveEmulatorEndpoint(): { host: string; port: number } {
  const raw = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8088").trim();
  const idx = raw.lastIndexOf(":");
  if (idx > 0) {
    const host = raw.slice(0, idx).replace(/^\[|\]$/g, "");
    const port = Number(raw.slice(idx + 1));
    if (host && Number.isFinite(port) && port > 0) {
      return { host, port };
    }
  }
  return { host: "127.0.0.1", port: 8088 };
}

describeIfEmulator("Gate 14B/14C — Firestore Rules 12-Scenario RBAC & Ledger Matrix", () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const rulesPath = path.resolve(process.cwd(), "firestore.rules");
    const rules = fs.readFileSync(rulesPath, "utf8");
    const { host, port } = resolveEmulatorEndpoint();
    testEnv = await initializeTestEnvironment({
      projectId: "finops-gate14b-rbac-matrix",
      firestore: { host, port, rules }
    });
  }, 45_000);

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  }, 20_000);

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();

      // Businesses
      await setDoc(doc(db, "businesses", "biz_a"), { id: "biz_a", ownerId: "uid_owner_a" });
      await setDoc(doc(db, "businesses", "biz_b"), { id: "biz_b", ownerId: "uid_owner_b" });

      // Users (tenant profiles without custom claims, matching Production architecture)
      await setDoc(doc(db, "users", "uid_owner_a"), {
        uid: "uid_owner_a",
        role: "OWNER",
        business_id: "biz_a",
        branch_id: "br_1",
        employeeId: "emp_owner_a",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_manager_a"), {
        uid: "uid_manager_a",
        role: "MANAGER",
        business_id: "biz_a",
        branch_id: "br_1",
        employeeId: "emp_mgr_a",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_emp1"), {
        uid: "uid_emp1",
        role: "EMPLOYEE",
        business_id: "biz_a",
        branch_id: "br_1",
        employeeId: "emp1",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_emp_no_id"), {
        uid: "uid_emp_no_id",
        role: "EMPLOYEE",
        business_id: "biz_a",
        branch_id: "br_1",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_accountant_a"), {
        uid: "uid_accountant_a",
        role: "ACCOUNTANT",
        business_id: "biz_a",
        branch_id: "br_1",
        employeeId: "emp_acc_a",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_auditor_a"), {
        uid: "uid_auditor_a",
        role: "AUDITOR",
        business_id: "biz_a",
        branch_id: "br_1",
        employeeId: "emp_aud_a",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_junior_teller_a"), {
        uid: "uid_junior_teller_a",
        role: "JUNIOR_TELLER",
        business_id: "biz_a",
        branch_id: "br_1",
        employeeId: "emp_jt_a",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_senior_teller_a"), {
        uid: "uid_senior_teller_a",
        role: "SENIOR_TELLER",
        business_id: "biz_a",
        branch_id: "br_1",
        employeeId: "emp_st_a",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_head_teller_a"), {
        uid: "uid_head_teller_a",
        role: "HEAD_TELLER",
        business_id: "biz_a",
        branch_id: "br_1",
        employeeId: "emp_ht_a",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_mht_a"), {
        uid: "uid_mht_a",
        role: "MASTER_HEAD_TELLER",
        business_id: "biz_a",
        branch_id: "br_1",
        employeeId: "emp_mht_a",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_other_tenant"), {
        uid: "uid_other_tenant",
        role: "OWNER",
        business_id: "biz_b",
        branch_id: "br_b1",
        employeeId: "emp_owner_b",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_no_tenant"), {
        uid: "uid_no_tenant",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_unknown_role"), {
        uid: "uid_unknown_role",
        role: "EXTERNAL_GUEST",
        business_id: "biz_a",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "users", "uid_superadmin"), {
        uid: "uid_superadmin",
        role: "SUPER_ADMIN",
        status: "ACTIVE"
      });

      // Attendance & badges
      await setDoc(doc(db, "attendance_records", "att_emp1"), {
        id: "att_emp1",
        business_id: "biz_a",
        employeeId: "emp1",
        firebase_uid: "uid_emp1",
        employee_email: "emp1@biz.test",
        branchId: "br_1",
        date: "2026-12-15",
        status: "NORMAL"
      });
      await setDoc(doc(db, "attendance_records", "att_emp2"), {
        id: "att_emp2",
        business_id: "biz_a",
        employeeId: "emp2",
        firebase_uid: "uid_emp2",
        branchId: "br_1",
        date: "2026-12-15",
        status: "NORMAL"
      });
      await setDoc(doc(db, "attendance_records", "att_biz_b"), {
        id: "att_biz_b",
        business_id: "biz_b",
        employeeId: "emp_b1",
        firebase_uid: "uid_emp_b1",
        branchId: "br_b1",
        date: "2026-12-15",
        status: "NORMAL"
      });
      await setDoc(doc(db, "employee_badges", "badge_emp1"), {
        id: "badge_emp1",
        business_id: "biz_a",
        employeeId: "emp1",
        firebase_uid: "uid_emp1",
        branchId: "br_1",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "employee_badges", "badge_emp2"), {
        id: "badge_emp2",
        business_id: "biz_a",
        employeeId: "emp2",
        firebase_uid: "uid_emp2",
        branchId: "br_1",
        status: "ACTIVE"
      });

      // Ledger transactions (company-level br_1, emp1-owned, emp2-owned, other tenant)
      await setDoc(doc(db, "ledger_transactions", "tx_biz_a"), {
        id: "tx_biz_a",
        business_id: "biz_a",
        branch_id: "br_1",
        amount: 1000,
        currency: "HTG",
        date: "2026-12-15"
      });
      await setDoc(doc(db, "ledger_transactions", "tx_biz_a_emp1"), {
        id: "tx_biz_a_emp1",
        business_id: "biz_a",
        employeeId: "emp1",
        employeeUid: "uid_emp1",
        amount: 250,
        currency: "HTG",
        date: "2026-12-15"
      });
      await setDoc(doc(db, "ledger_transactions", "tx_biz_a_emp2"), {
        id: "tx_biz_a_emp2",
        business_id: "biz_a",
        employeeId: "emp2",
        employeeUid: "uid_emp2",
        amount: 300,
        currency: "HTG",
        date: "2026-12-15"
      });
      await setDoc(doc(db, "ledger_transactions", "tx_biz_b"), {
        id: "tx_biz_b",
        business_id: "biz_b",
        amount: 2000,
        currency: "HTG",
        date: "2026-12-15"
      });

      // Financial, transfers, payroll, workspace
      await setDoc(doc(db, "expense_claims", "claim_emp1"), {
        id: "claim_emp1",
        business_id: "biz_a",
        employeeId: "emp1",
        employeeUid: "uid_emp1",
        createdByUid: "uid_emp1",
        status: "PENDING"
      });
      await setDoc(doc(db, "internal_transfers", "tr_biz_a"), {
        id: "tr_biz_a",
        business_id: "biz_a",
        branch_id: "br_1",
        status: "PENDING_APPROVAL",
        amount: 5000
      });
      await setDoc(doc(db, "payroll_cycles", "cyc_biz_a"), {
        id: "cyc_biz_a",
        business_id: "biz_a",
        status: "DRAFT"
      });
      await setDoc(doc(db, "workspace_settings_history", "wsh_biz_a"), {
        id: "wsh_biz_a",
        business_id: "biz_a",
        changedAt: "2026-12-15T12:00:00.000Z"
      });
      await setDoc(doc(db, "businesses", "biz_a", "settings", "features"), {
        payroll: true
      });
    });
  });

  it("Scenarios 1-6: EMPLOYEE self-access allowed, colleague/cross-tenant/direct-writes denied", async () => {
    const db = testEnv.authenticatedContext("uid_emp1", {
      email: "emp1@biz.test",
      email_verified: true
    }).firestore();

    // 1. Own attendance read (get + list)
    await assertSucceeds(getDoc(doc(db, "attendance_records", "att_emp1")));
    await assertSucceeds(
      getDocs(
        query(
          collection(db, "attendance_records"),
          where("business_id", "==", "biz_a"),
          where("employeeId", "==", "emp1")
        )
      )
    );
    // 2. Colleague attendance denied
    await assertFails(getDoc(doc(db, "attendance_records", "att_emp2")));
    // 3. Own badge read
    await assertSucceeds(getDoc(doc(db, "employee_badges", "badge_emp1")));
    // 4. Colleague badge denied
    await assertFails(getDoc(doc(db, "employee_badges", "badge_emp2")));
    // 5. Cross-tenant denied
    await assertFails(getDoc(doc(db, "attendance_records", "att_biz_b")));
    await assertFails(getDoc(doc(db, "ledger_transactions", "tx_biz_b")));
    // 6. Direct unauthorized writes denied
    await assertFails(updateDoc(doc(db, "attendance_records", "att_emp1"), { status: "TAMPERED" }));
    await assertFails(deleteDoc(doc(db, "employee_badges", "badge_emp1")));
    await assertFails(setDoc(doc(db, "expense_claims", "claim_forged"), { business_id: "biz_a" }));
    await assertFails(setDoc(doc(db, "ledger_transactions", "tx_forged"), { business_id: "biz_a" }));
  });

  it("Scenario 7: EMPLOYEE without employeeId or custom claim is denied access to non-UID-matched records", async () => {
    const db = testEnv.authenticatedContext("uid_emp_no_id", {
      email: "noid@biz.test",
      email_verified: true
    }).firestore();

    await assertFails(getDoc(doc(db, "attendance_records", "att_emp1")));
    await assertFails(getDoc(doc(db, "employee_badges", "badge_emp1")));
    await assertFails(
      getDocs(
        query(
          collection(db, "attendance_records"),
          where("business_id", "==", "biz_a"),
          where("employeeId", "==", "emp1")
        )
      )
    );
  });

  it("Scenario 8: Unverified email cannot match records by email", async () => {
    const db = testEnv.authenticatedContext("uid_unverified_spoof", {
      email: "emp1@biz.test",
      email_verified: false,
      business_id: "biz_a",
      role: "EMPLOYEE"
    }).firestore();

    await assertFails(getDoc(doc(db, "attendance_records", "att_emp1")));
  });

  it("Scenario 9: ACCOUNTANT has authorized financial read access and does NOT inherit MANAGER/OWNER admin writes", async () => {
    const db = testEnv.authenticatedContext("uid_accountant_a", {
      email: "acc@biz.test",
      email_verified: true
    }).firestore();

    // Authorized financial/payroll reads (get + list)
    await assertSucceeds(getDoc(doc(db, "ledger_transactions", "tx_biz_a")));
    await assertSucceeds(
      getDocs(query(collection(db, "ledger_transactions"), where("business_id", "==", "biz_a")))
    );
    await assertSucceeds(getDoc(doc(db, "expense_claims", "claim_emp1")));
    await assertSucceeds(getDoc(doc(db, "payroll_cycles", "cyc_biz_a")));

    // Cross-tenant denied
    await assertFails(getDoc(doc(db, "ledger_transactions", "tx_biz_b")));

    // Server-authoritative ledger write denied
    await assertFails(setDoc(doc(db, "ledger_transactions", "tx_acc_forged"), { business_id: "biz_a" }));

    // Does NOT inherit MANAGER/OWNER admin permissions
    await assertFails(getDoc(doc(db, "workspace_settings_history", "wsh_biz_a")));
    await assertFails(setDoc(doc(db, "payroll_cycles", "cyc_new"), { business_id: "biz_a", status: "DRAFT" }));
    await assertFails(setDoc(doc(db, "employees", "emp_new"), { business_id: "biz_a", name: "Unauthorized" }));
  });

  it("Scenario 10: AUDITOR is strictly read-only (get + list on ledger_transactions succeed within expression limit)", async () => {
    const db = testEnv.authenticatedContext("uid_auditor_a", {
      email: "aud@biz.test",
      email_verified: true
    }).firestore();

    // Reads within tenant allowed (get + list)
    await assertSucceeds(getDoc(doc(db, "ledger_transactions", "tx_biz_a")));
    await assertSucceeds(
      getDocs(query(collection(db, "ledger_transactions"), where("business_id", "==", "biz_a")))
    );
    await assertSucceeds(getDoc(doc(db, "payroll_cycles", "cyc_biz_a")));
    await assertSucceeds(getDoc(doc(db, "attendance_records", "att_emp1")));
    await assertSucceeds(getDoc(doc(db, "expense_claims", "claim_emp1")));

    // Cross-tenant denied
    await assertFails(getDoc(doc(db, "ledger_transactions", "tx_biz_b")));

    // All writes strictly denied
    await assertFails(setDoc(doc(db, "transactions", "tx_aud"), { business_id: "biz_a" }));
    await assertFails(setDoc(doc(db, "ledger_transactions", "tx_aud"), { business_id: "biz_a" }));
    await assertFails(updateDoc(doc(db, "ledger_transactions", "tx_biz_a"), { amount: 9999 }));
    await assertFails(deleteDoc(doc(db, "ledger_transactions", "tx_biz_a")));
    await assertFails(setDoc(doc(db, "employees", "emp_aud_new"), { business_id: "biz_a" }));
    await assertFails(setDoc(doc(db, "payroll_cycles", "cyc_aud"), { business_id: "biz_a", status: "DRAFT" }));
    await assertFails(updateDoc(doc(db, "internal_transfers", "tr_biz_a"), { status: "APPROVED" }));
  });

  it("Scenario 11: MASTER_HEAD_TELLER cannot approve or mutate internal transfers", async () => {
    const db = testEnv.authenticatedContext("uid_mht_a", {
      email: "mht@biz.test",
      email_verified: true
    }).firestore();

    // Read within tenant allowed
    await assertSucceeds(getDoc(doc(db, "internal_transfers", "tr_biz_a")));

    // Create, approve/update, delete strictly denied client-side
    await assertFails(updateDoc(doc(db, "internal_transfers", "tr_biz_a"), { status: "APPROVED" }));
    await assertFails(setDoc(doc(db, "internal_transfers", "tr_new"), { business_id: "biz_a", status: "APPROVED" }));
    await assertFails(deleteDoc(doc(db, "internal_transfers", "tr_biz_a")));
  });

  it("Scenario 12: SUPER_ADMIN permissions remain strictly distinct from tenant OWNER", async () => {
    const ownerDb = testEnv.authenticatedContext("uid_owner_a", {
      email: "owner@biz.test",
      email_verified: true
    }).firestore();
    const superDb = testEnv.authenticatedContext("uid_superadmin", {
      email: "superadmin@finops.com",
      email_verified: true,
      role: "SUPER_ADMIN",
      is_super_admin: true
    }).firestore();

    // OWNER cannot read another tenant or mutate platform features/entitlements
    await assertFails(getDoc(doc(ownerDb, "ledger_transactions", "tx_biz_b")));
    await assertFails(
      setDoc(doc(ownerDb, "businesses", "biz_a", "settings", "features"), { payroll: true, unlimited: true })
    );

    // SUPER_ADMIN can read across tenants and manage platform features/entitlements
    await assertSucceeds(getDoc(doc(superDb, "ledger_transactions", "tx_biz_b")));
    await assertSucceeds(
      setDoc(doc(superDb, "businesses", "biz_a", "settings", "features"), { payroll: true, unlimited: true })
    );
  });

  it("Gate 14C Ledger Matrix: tenant-wide roles read full tenant ledger, branch-scoped roles read own branch only, writes & cross-tenant denied", async () => {
    const tenantWideUids = [
      "uid_owner_a",
      "uid_accountant_a",
      "uid_auditor_a",
      "uid_mht_a"
    ];
    const branchScopedUids = [
      "uid_manager_a",
      "uid_junior_teller_a",
      "uid_senior_teller_a",
      "uid_head_teller_a"
    ];

    for (const uid of tenantWideUids) {
      const db = testEnv.authenticatedContext(uid, {
        email: `${uid}@biz.test`,
        email_verified: true
      }).firestore();

      await assertSucceeds(getDoc(doc(db, "ledger_transactions", "tx_biz_a")));
      await assertSucceeds(
        getDocs(query(collection(db, "ledger_transactions"), where("business_id", "==", "biz_a")))
      );
      await assertFails(getDoc(doc(db, "ledger_transactions", "tx_biz_b")));
      await assertFails(
        getDocs(query(collection(db, "ledger_transactions"), where("business_id", "==", "biz_b")))
      );
      await assertFails(setDoc(doc(db, "ledger_transactions", `tx_new_${uid}`), { business_id: "biz_a" }));
      await assertFails(updateDoc(doc(db, "ledger_transactions", "tx_biz_a"), { amount: 1 }));
      await assertFails(deleteDoc(doc(db, "ledger_transactions", "tx_biz_a")));
    }

    for (const uid of branchScopedUids) {
      const db = testEnv.authenticatedContext(uid, {
        email: `${uid}@biz.test`,
        email_verified: true
      }).firestore();

      await assertSucceeds(getDoc(doc(db, "ledger_transactions", "tx_biz_a")));
      await assertSucceeds(
        getDocs(
          query(
            collection(db, "ledger_transactions"),
            where("business_id", "==", "biz_a"),
            where("branch_id", "==", "br_1")
          )
        )
      );
      // Unscoped tenant-wide list strictly denied for branch-scoped roles (Gate TILL-02C)
      await assertFails(
        getDocs(query(collection(db, "ledger_transactions"), where("business_id", "==", "biz_a")))
      );
      await assertFails(getDoc(doc(db, "ledger_transactions", "tx_biz_b")));
      await assertFails(
        getDocs(query(collection(db, "ledger_transactions"), where("business_id", "==", "biz_b")))
      );
      await assertFails(setDoc(doc(db, "ledger_transactions", `tx_new_${uid}`), { business_id: "biz_a" }));
      await assertFails(updateDoc(doc(db, "ledger_transactions", "tx_biz_a"), { amount: 1 }));
      await assertFails(deleteDoc(doc(db, "ledger_transactions", "tx_biz_a")));
    }
  });

  it("Gate 14C Ledger Matrix: EMPLOYEE reads ONLY own ledger records; cross-tenant, no-tenant, and unknown roles denied", async () => {
    // EMPLOYEE: own record allowed (get + list), colleague & company-wide denied
    const empDb = testEnv.authenticatedContext("uid_emp1", {
      email: "emp1@biz.test",
      email_verified: true
    }).firestore();

    await assertSucceeds(getDoc(doc(empDb, "ledger_transactions", "tx_biz_a_emp1")));
    await assertSucceeds(
      getDocs(
        query(
          collection(empDb, "ledger_transactions"),
          where("business_id", "==", "biz_a"),
          where("employeeId", "==", "emp1")
        )
      )
    );
    await assertFails(getDoc(doc(empDb, "ledger_transactions", "tx_biz_a_emp2")));
    await assertFails(getDoc(doc(empDb, "ledger_transactions", "tx_biz_a")));
    await assertFails(
      getDocs(query(collection(empDb, "ledger_transactions"), where("business_id", "==", "biz_a")))
    );
    await assertFails(updateDoc(doc(empDb, "ledger_transactions", "tx_biz_a_emp1"), { amount: 999 }));
    await assertFails(deleteDoc(doc(empDb, "ledger_transactions", "tx_biz_a_emp1")));

    // Other tenant (biz_b OWNER) denied biz_a
    const otherTenantDb = testEnv.authenticatedContext("uid_other_tenant", {
      email: "owner_b@biz.test",
      email_verified: true
    }).firestore();
    await assertFails(getDoc(doc(otherTenantDb, "ledger_transactions", "tx_biz_a")));
    await assertFails(
      getDocs(query(collection(otherTenantDb, "ledger_transactions"), where("business_id", "==", "biz_a")))
    );

    // User without valid tenant identity denied
    const noTenantDb = testEnv.authenticatedContext("uid_no_tenant", {
      email: "notenant@biz.test",
      email_verified: true
    }).firestore();
    await assertFails(getDoc(doc(noTenantDb, "ledger_transactions", "tx_biz_a")));
    await assertFails(
      getDocs(query(collection(noTenantDb, "ledger_transactions"), where("business_id", "==", "biz_a")))
    );

    // Unknown role in biz_a denied non-self ledger records
    const unknownRoleDb = testEnv.authenticatedContext("uid_unknown_role", {
      email: "guest@biz.test",
      email_verified: true
    }).firestore();
    await assertFails(getDoc(doc(unknownRoleDb, "ledger_transactions", "tx_biz_a")));
    await assertFails(getDoc(doc(unknownRoleDb, "ledger_transactions", "tx_biz_a_emp1")));
    await assertFails(
      getDocs(query(collection(unknownRoleDb, "ledger_transactions"), where("business_id", "==", "biz_a")))
    );
  });
});
