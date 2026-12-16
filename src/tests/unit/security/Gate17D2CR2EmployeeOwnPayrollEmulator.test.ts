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
import { doc, getDoc, getDocs, setDoc, collection, query, where, limit } from "firebase/firestore";

const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;
const PROJECT_ID = "finops-gate17d2cr2-payroll-test";

describe("Gate 17D.2C-R2 — Firestore Rules Emulator Matrix (Employee Own Payroll)", () => {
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
      await setDoc(doc(db, "users", "uid_emp_1"), {
        uid: "uid_emp_1",
        role: "EMPLOYEE",
        business_id: "biz_a",
        employeeId: "emp_1",
      });
      await setDoc(doc(db, "users", "uid_emp_unlinked"), {
        uid: "uid_emp_unlinked",
        role: "EMPLOYEE",
        business_id: "biz_a",
      });
      await setDoc(doc(db, "users", "uid_owner_a"), {
        uid: "uid_owner_a",
        role: "OWNER",
        business_id: "biz_a",
      });
      await setDoc(doc(db, "users", "uid_teller_a"), {
        uid: "uid_teller_a",
        role: "JUNIOR_TELLER",
        business_id: "biz_a",
        employeeId: "emp_teller",
      });

      // Payroll records
      await setDoc(doc(db, "payroll_records", "rec_a_emp1"), {
        id: "rec_a_emp1",
        business_id: "biz_a",
        employeeId: "emp_1",
        status: "SEALED",
        netPaid: 25000,
      });
      await setDoc(doc(db, "payroll_records", "rec_a_emp2"), {
        id: "rec_a_emp2",
        business_id: "biz_a",
        employeeId: "emp_2",
        status: "SEALED",
        netPaid: 40000,
      });
      await setDoc(doc(db, "payroll_records", "rec_b_emp1"), {
        id: "rec_b_emp1",
        business_id: "biz_b",
        employeeId: "emp_1",
        status: "SEALED",
        netPaid: 99000,
      });
    });
  });

  it("1. EMPLOYEE reading own payroll record (getDoc + self-filtered list) is ALLOWED", async () => {
    const empDb = testEnv
      .authenticatedContext("uid_emp_1", {
        role: "EMPLOYEE",
        business_id: "biz_a",
        employeeId: "emp_1",
      })
      .firestore();

    await assertSucceeds(getDoc(doc(empDb, "payroll_records", "rec_a_emp1")));
    await assertSucceeds(
      getDocs(
        query(
          collection(empDb, "payroll_records"),
          where("business_id", "==", "biz_a"),
          where("employeeId", "==", "emp_1")
        )
      )
    );
  });

  it("2. EMPLOYEE reading another employee's payroll record is DENIED", async () => {
    const empDb = testEnv
      .authenticatedContext("uid_emp_1", {
        role: "EMPLOYEE",
        business_id: "biz_a",
        employeeId: "emp_1",
      })
      .firestore();

    await assertFails(getDoc(doc(empDb, "payroll_records", "rec_a_emp2")));
    await assertFails(
      getDocs(
        query(
          collection(empDb, "payroll_records"),
          where("business_id", "==", "biz_a"),
          where("employeeId", "==", "emp_2")
        )
      )
    );
  });

  it("3. EMPLOYEE reading a payroll record from another tenant is DENIED", async () => {
    const empDb = testEnv
      .authenticatedContext("uid_emp_1", {
        role: "EMPLOYEE",
        business_id: "biz_a",
        employeeId: "emp_1",
      })
      .firestore();

    await assertFails(getDoc(doc(empDb, "payroll_records", "rec_b_emp1")));
    await assertFails(
      getDocs(
        query(
          collection(empDb, "payroll_records"),
          where("business_id", "==", "biz_b"),
          where("employeeId", "==", "emp_1")
        )
      )
    );
  });

  it("4. EMPLOYEE without linked employeeId is DENIED", async () => {
    const unlinkedDb = testEnv
      .authenticatedContext("uid_emp_unlinked", {
        role: "EMPLOYEE",
        business_id: "biz_a",
      })
      .firestore();

    await assertFails(getDoc(doc(unlinkedDb, "payroll_records", "rec_a_emp1")));
    await assertFails(
      getDocs(
        query(
          collection(unlinkedDb, "payroll_records"),
          where("business_id", "==", "biz_a"),
          where("employeeId", "==", "emp_1")
        )
      )
    );
  });

  it("5. OWNER querying multiple payroll records in own tenant is ALLOWED (cross-tenant DENIED)", async () => {
    const ownerDb = testEnv
      .authenticatedContext("uid_owner_a", {
        role: "OWNER",
        business_id: "biz_a",
      })
      .firestore();

    await assertSucceeds(
      getDocs(query(collection(ownerDb, "payroll_records"), where("business_id", "==", "biz_a")))
    );
    await assertFails(
      getDocs(query(collection(ownerDb, "payroll_records"), where("business_id", "==", "biz_b")))
    );
  });

  it("6. JUNIOR_TELLER without global payroll read permission is DENIED", async () => {
    const tellerDb = testEnv
      .authenticatedContext("uid_teller_a", {
        role: "JUNIOR_TELLER",
        business_id: "biz_a",
        employeeId: "emp_teller",
      })
      .firestore();

    await assertFails(
      getDocs(query(collection(tellerDb, "payroll_records"), where("business_id", "==", "biz_a")))
    );
    await assertFails(getDoc(doc(tellerDb, "payroll_records", "rec_a_emp1")));
  });

  it("7. EMPLOYEE running an unfiltered payroll_records query (bypassing client filter) is DENIED", async () => {
    const empDb = testEnv
      .authenticatedContext("uid_emp_1", {
        role: "EMPLOYEE",
        business_id: "biz_a",
        employeeId: "emp_1",
      })
      .firestore();

    await assertFails(
      getDocs(query(collection(empDb, "payroll_records"), where("business_id", "==", "biz_a"), limit(300)))
    );
  });
});
