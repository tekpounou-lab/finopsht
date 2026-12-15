import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment
} from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc, deleteDoc, collection, query, where, getDocs } from "firebase/firestore";
import fs from "fs";
import path from "path";

const HAS_EMULATOR = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

/**
 * Gate 12 — Live Firestore Rules Runtime Verification Suite (@firebase/rules-unit-testing).
 * Execute with:
 *   firebase emulators:exec --only firestore "npx vitest run src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts"
 * Skipped automatically when FIRESTORE_EMULATOR_HOST is not set (e.g. environments without Java runtime).
 */
describe.skipIf(!HAS_EMULATOR)("Gate 12 — Firestore Rules Runtime Emulator Verification", () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
    testEnv = await initializeTestEnvironment({
      projectId: "finops-gate12-rules-test",
      firestore: { rules }
    });
  });

  afterAll(async () => {
    await testEnv?.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "users/uid_emp1"), {
        uid: "uid_emp1",
        role: "EMPLOYEE",
        business_id: "biz_a",
        branch_id: "br_1",
        email: "emp1@biz-a.test"
      });
      await setDoc(doc(db, "users/uid_emp2"), {
        uid: "uid_emp2",
        role: "EMPLOYEE",
        business_id: "biz_a",
        branch_id: "br_2",
        email: "emp2@biz-a.test"
      });
      await setDoc(doc(db, "users/uid_mgr1"), {
        uid: "uid_mgr1",
        role: "MANAGER",
        business_id: "biz_a",
        branch_id: "br_1",
        email: "mgr1@biz-a.test"
      });
      await setDoc(doc(db, "employees/emp1"), {
        id: "emp1",
        firebase_uid: "uid_emp1",
        business_id: "biz_a",
        branchId: "br_1",
        email: "emp1@biz-a.test"
      });
      await setDoc(doc(db, "employees/emp2"), {
        id: "emp2",
        firebase_uid: "uid_emp2",
        business_id: "biz_a",
        branchId: "br_2",
        email: "emp2@biz-a.test"
      });
      await setDoc(doc(db, "attendance_records/att_emp1"), {
        id: "att_emp1",
        business_id: "biz_a",
        employeeId: "emp1",
        firebase_uid: "uid_emp1",
        branchId: "br_1",
        date: "2026-12-15"
      });
      await setDoc(doc(db, "attendance_records/att_emp2"), {
        id: "att_emp2",
        business_id: "biz_a",
        employeeId: "emp2",
        firebase_uid: "uid_emp2",
        branchId: "br_2",
        date: "2026-12-15"
      });
      await setDoc(doc(db, "employee_badges/badge_emp1"), {
        id: "badge_emp1",
        business_id: "biz_a",
        employeeId: "emp1",
        firebase_uid: "uid_emp1",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "employee_badges/badge_emp2"), {
        id: "badge_emp2",
        business_id: "biz_a",
        employeeId: "emp2",
        firebase_uid: "uid_emp2",
        status: "ACTIVE"
      });
      await setDoc(doc(db, "attendance_justifications/just_emp1"), {
        id: "just_emp1",
        business_id: "biz_a",
        employeeId: "emp1",
        firebase_uid: "uid_emp1",
        status: "PENDING"
      });
      await setDoc(doc(db, "attendance_idempotency/idem_1"), {
        business_id: "biz_a",
        employeeId: "emp1"
      });
    });
  });

  it("allows EMPLOYEE to read own attendance & badge, denies colleague attendance/badge, and denies all direct writes", async () => {
    const emp1Db = testEnv
      .authenticatedContext("uid_emp1", {
        role: "EMPLOYEE",
        business_id: "biz_a",
        email: "emp1@biz-a.test",
        email_verified: true
      })
      .firestore();

    await assertSucceeds(getDoc(doc(emp1Db, "attendance_records/att_emp1")));
    await assertFails(getDoc(doc(emp1Db, "attendance_records/att_emp2")));

    await assertSucceeds(getDoc(doc(emp1Db, "employee_badges/badge_emp1")));
    await assertFails(getDoc(doc(emp1Db, "employee_badges/badge_emp2")));

    await assertSucceeds(getDoc(doc(emp1Db, "attendance_justifications/just_emp1")));
    await assertFails(
      setDoc(doc(emp1Db, "attendance_justifications/just_direct"), {
        business_id: "biz_a",
        employeeId: "emp1",
        status: "PENDING"
      })
    );
    await assertFails(
      updateDoc(doc(emp1Db, "attendance_records/att_emp1"), { status: "NORMAL" })
    );
    await assertFails(deleteDoc(doc(emp1Db, "employee_badges/badge_emp1")));
    await assertFails(getDoc(doc(emp1Db, "attendance_idempotency/idem_1")));

    // Scoped list query succeeds for own records; tenant-wide unscoped list fails
    await assertSucceeds(
      getDocs(
        query(
          collection(emp1Db, "attendance_records"),
          where("business_id", "==", "biz_a"),
          where("employeeId", "==", "emp1")
        )
      )
    );
    await assertFails(
      getDocs(query(collection(emp1Db, "attendance_records"), where("business_id", "==", "biz_a")))
    );
  });

  it("denies unverified email matching on self records", async () => {
    const unverifiedDb = testEnv
      .authenticatedContext("uid_other", {
        role: "EMPLOYEE",
        business_id: "biz_a",
        email: "emp1@biz-a.test",
        email_verified: false
      })
      .firestore();

    await assertFails(getDoc(doc(unverifiedDb, "attendance_records/att_emp1")));
  });
});
