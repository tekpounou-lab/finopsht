// @vitest-environment node
import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { doc, getDoc, getDocs, setDoc, collection, query, where } from "firebase/firestore";

const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;
const PROJECT_ID = "finops-gate17d2fr-rules-test";

describe("Gate 17D.2F-R — Firestore Rules Emulator Matrix (Untouched Rules)", () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const rulesPath = path.resolve(process.cwd(), "firestore.rules");
    const rules = fs.readFileSync(rulesPath, "utf8");
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        host: FIRESTORE_HOST,
        port: FIRESTORE_PORT,
        rules,
      },
    });
  }, 60_000);

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "businesses", "biz_a"), { id: "biz_a", ownerId: "uid_owner_a", name: "Biz A" });
      await setDoc(doc(db, "businesses", "biz_b"), { id: "biz_b", ownerId: "uid_owner_b", name: "Biz B" });

      // Users
      await setDoc(doc(db, "users", "uid_owner_a"), { uid: "uid_owner_a", role: "OWNER", business_id: "biz_a" });
      await setDoc(doc(db, "users", "uid_acc_a"), { uid: "uid_acc_a", role: "ACCOUNTANT", business_id: "biz_a" });
      await setDoc(doc(db, "users", "uid_aud_a"), { uid: "uid_aud_a", role: "AUDITOR", business_id: "biz_a" });
      await setDoc(doc(db, "users", "uid_jt_a"), { uid: "uid_jt_a", role: "JUNIOR_TELLER", business_id: "biz_a", employeeId: "emp_jt" });
      await setDoc(doc(db, "users", "uid_mht_a"), { uid: "uid_mht_a", role: "MASTER_HEAD_TELLER", business_id: "biz_a", employeeId: "emp_mht" });
      await setDoc(doc(db, "users", "uid_emp_a"), { uid: "uid_emp_a", role: "EMPLOYEE", business_id: "biz_a", employeeId: "emp_1" });

      // Tenant A & B data
      await setDoc(doc(db, "employees", "emp_1"), { id: "emp_1", business_id: "biz_a", firebase_uid: "uid_emp_a", name: "Emp 1" });
      await setDoc(doc(db, "employees", "emp_jt"), { id: "emp_jt", business_id: "biz_a", firebase_uid: "uid_jt_a", name: "Teller 1" });
      await setDoc(doc(db, "employees", "emp_b1"), { id: "emp_b1", business_id: "biz_b", firebase_uid: "uid_emp_b", name: "Emp B" });

      await setDoc(doc(db, "salary_advances", "adv_a"), { id: "adv_a", business_id: "biz_a", employeeId: "emp_1", amount: 5000 });
      await setDoc(doc(db, "salary_advances", "adv_b"), { id: "adv_b", business_id: "biz_b", employeeId: "emp_b1", amount: 5000 });
      await setDoc(doc(db, "payroll_bonuses", "bon_a"), { id: "bon_a", business_id: "biz_a", employeeId: "emp_1", amount: 2000 });
      await setDoc(doc(db, "payroll_deductions", "ded_a"), { id: "ded_a", business_id: "biz_a", employeeId: "emp_1", amount: 1000 });
      await setDoc(doc(db, "invitations", "inv_a"), { id: "inv_a", business_id: "biz_a", email: "new@biza.com", status: "PENDING" });
      await setDoc(doc(db, "invitations", "inv_b"), { id: "inv_b", business_id: "biz_b", email: "new@bizb.com", status: "PENDING" });
    });
  });

  it("1. OWNER reads tenant-wide HR/payroll, invitations, and employees in own tenant, denied cross-tenant", async () => {
    const ownerDb = testEnv.authenticatedContext("uid_owner_a", { role: "OWNER", business_id: "biz_a" }).firestore();
    await assertSucceeds(getDocs(query(collection(ownerDb, "salary_advances"), where("business_id", "==", "biz_a"))));
    await assertSucceeds(getDocs(query(collection(ownerDb, "payroll_bonuses"), where("business_id", "==", "biz_a"))));
    await assertSucceeds(getDocs(query(collection(ownerDb, "payroll_deductions"), where("business_id", "==", "biz_a"))));
    await assertSucceeds(getDocs(query(collection(ownerDb, "invitations"), where("business_id", "==", "biz_a"))));
    await assertSucceeds(getDocs(query(collection(ownerDb, "employees"), where("business_id", "==", "biz_a"))));

    // Cross-tenant strictly denied
    await assertFails(getDocs(query(collection(ownerDb, "salary_advances"), where("business_id", "==", "biz_b"))));
    await assertFails(getDocs(query(collection(ownerDb, "invitations"), where("business_id", "==", "biz_b"))));
    await assertFails(getDocs(query(collection(ownerDb, "employees"), where("business_id", "==", "biz_b"))));
  });

  it("2. ACCOUNTANT & AUDITOR read tenant-wide HR/payroll and employees, but are DENIED tenant-wide invitations", async () => {
    for (const [uid, role] of [
      ["uid_acc_a", "ACCOUNTANT"],
      ["uid_aud_a", "AUDITOR"],
    ] as const) {
      const db = testEnv.authenticatedContext(uid, { role, business_id: "biz_a" }).firestore();
      await assertSucceeds(getDocs(query(collection(db, "salary_advances"), where("business_id", "==", "biz_a"))));
      await assertSucceeds(getDocs(query(collection(db, "payroll_bonuses"), where("business_id", "==", "biz_a"))));
      await assertSucceeds(getDocs(query(collection(db, "payroll_deductions"), where("business_id", "==", "biz_a"))));
      await assertSucceeds(getDocs(query(collection(db, "employees"), where("business_id", "==", "biz_a"))));
      await assertFails(getDocs(query(collection(db, "invitations"), where("business_id", "==", "biz_a"))));
    }
  });

  it("3. JUNIOR_TELLER & MASTER_HEAD_TELLER are DENIED tenant-wide HR/payroll, invitations, and employees, while keeping own employee record", async () => {
    const jtDb = testEnv
      .authenticatedContext("uid_jt_a", { role: "JUNIOR_TELLER", business_id: "biz_a", employeeId: "emp_jt" })
      .firestore();
    await assertFails(getDocs(query(collection(jtDb, "salary_advances"), where("business_id", "==", "biz_a"))));
    await assertFails(getDocs(query(collection(jtDb, "payroll_bonuses"), where("business_id", "==", "biz_a"))));
    await assertFails(getDocs(query(collection(jtDb, "payroll_deductions"), where("business_id", "==", "biz_a"))));
    await assertFails(getDocs(query(collection(jtDb, "invitations"), where("business_id", "==", "biz_a"))));
    await assertFails(getDocs(query(collection(jtDb, "employees"), where("business_id", "==", "biz_a"))));
    // Own employee doc preserved
    await assertSucceeds(getDoc(doc(jtDb, "employees", "emp_jt")));
    await assertFails(getDoc(doc(jtDb, "employees", "emp_1")));

    const mhtDb = testEnv
      .authenticatedContext("uid_mht_a", { role: "MASTER_HEAD_TELLER", business_id: "biz_a", employeeId: "emp_mht" })
      .firestore();
    await assertFails(getDocs(query(collection(mhtDb, "salary_advances"), where("business_id", "==", "biz_a"))));
    await assertFails(getDocs(query(collection(mhtDb, "invitations"), where("business_id", "==", "biz_a"))));
    await assertFails(getDocs(query(collection(mhtDb, "employees"), where("business_id", "==", "biz_a"))));
  });

  it("4. EMPLOYEE keeps self-scoped employee read and is DENIED global HR/payroll, invitations, and other employees", async () => {
    const empDb = testEnv
      .authenticatedContext("uid_emp_a", { role: "EMPLOYEE", business_id: "biz_a", employeeId: "emp_1" })
      .firestore();
    await assertSucceeds(getDoc(doc(empDb, "employees", "emp_1")));
    await assertFails(getDoc(doc(empDb, "employees", "emp_jt")));
    await assertFails(getDocs(query(collection(empDb, "employees"), where("business_id", "==", "biz_a"))));
    await assertFails(getDocs(query(collection(empDb, "salary_advances"), where("business_id", "==", "biz_a"))));
    await assertFails(getDocs(query(collection(empDb, "invitations"), where("business_id", "==", "biz_a"))));
  });
});
