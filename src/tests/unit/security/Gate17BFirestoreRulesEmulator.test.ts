import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, collection, query, where } from "firebase/firestore";

const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;
const PROJECT_ID = "finops-gate17b-rules-test";

describe("Gate 17B — Firestore Rules Emulator Matrix (G17A2-P1-01 & G17A2-P1-02)", () => {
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

      await setDoc(doc(db, "users", "uid_emp_a"), { uid: "uid_emp_a", role: "EMPLOYEE", business_id: "biz_a", employeeId: "emp_a" });
      await setDoc(doc(db, "users", "uid_aud_a"), { uid: "uid_aud_a", role: "AUDITOR", business_id: "biz_a" });
      await setDoc(doc(db, "users", "uid_acc_a"), { uid: "uid_acc_a", role: "ACCOUNTANT", business_id: "biz_a" });
      await setDoc(doc(db, "users", "uid_mgr_a"), { uid: "uid_mgr_a", role: "MANAGER", business_id: "biz_a", branchId: "branch_1" });
      await setDoc(doc(db, "users", "uid_owner_a"), { uid: "uid_owner_a", role: "OWNER", business_id: "biz_a" });

      await setDoc(doc(db, "financial_snapshots", "fs_a"), { business_id: "biz_a", totalRevenue: 100000 });
      await setDoc(doc(db, "financial_snapshots", "fs_b"), { business_id: "biz_b", totalRevenue: 200000 });
      await setDoc(doc(db, "analytics_snapshots", "as_a"), { business_id: "biz_a", kpi: 1 });
      await setDoc(doc(db, "business_snapshots", "biz_a"), { business_id: "biz_a", cash: 50000 });
      await setDoc(doc(db, "metric_snapshots", "ms_a"), { business_id: "biz_a", metric: "rev" });
      await setDoc(doc(db, "financial_metrics", "fm_a"), { business_id: "biz_a", metric: "profit" });
      await setDoc(doc(db, "businesses", "biz_a", "metric_snapshots", "bms_a"), { business_id: "biz_a", value: 1 });
      await setDoc(doc(db, "businesses", "biz_a", "invoices", "binv_a"), { business_id: "biz_a", totalAmount: 5000, status: "DRAFT" });
      await setDoc(doc(db, "invoices", "inv_a"), { business_id: "biz_a", totalAmount: 15000, status: "DRAFT" });
      await setDoc(doc(db, "invoices", "inv_b"), { business_id: "biz_b", totalAmount: 99000, status: "DRAFT" });

      await setDoc(doc(db, "employee_performance_snapshots", "eps_self"), {
        business_id: "biz_a",
        employeeId: "emp_a",
        uid: "uid_emp_a",
        score: 95,
      });
      await setDoc(doc(db, "employee_performance_snapshots", "eps_colleague"), {
        business_id: "biz_a",
        employeeId: "emp_other",
        uid: "uid_other",
        score: 70,
      });
    });
  });

  it("G17A2-P1-01: denies EMPLOYEE global analytics/snapshots/invoices & colleague performance, allows self performance snapshot", async () => {
    const empDb = testEnv.authenticatedContext("uid_emp_a", {
      role: "EMPLOYEE",
      business_id: "biz_a",
      employeeId: "emp_a",
    }).firestore();

    await assertFails(getDoc(doc(empDb, "financial_snapshots", "fs_a")));
    await assertFails(getDocs(query(collection(empDb, "financial_snapshots"), where("business_id", "==", "biz_a"))));
    await assertFails(getDoc(doc(empDb, "analytics_snapshots", "as_a")));
    await assertFails(getDoc(doc(empDb, "business_snapshots", "biz_a")));
    await assertFails(getDoc(doc(empDb, "metric_snapshots", "ms_a")));
    await assertFails(getDoc(doc(empDb, "financial_metrics", "fm_a")));
    await assertFails(getDoc(doc(empDb, "businesses", "biz_a", "metric_snapshots", "bms_a")));
    await assertFails(getDoc(doc(empDb, "invoices", "inv_a")));
    await assertFails(getDoc(doc(empDb, "businesses", "biz_a", "invoices", "binv_a")));

    // Colleague performance snapshot DENIED; self performance snapshot ALLOWED
    await assertFails(getDoc(doc(empDb, "employee_performance_snapshots", "eps_colleague")));
    await assertSucceeds(getDoc(doc(empDb, "employee_performance_snapshots", "eps_self")));

    // Direct writes DENIED for EMPLOYEE
    await assertFails(setDoc(doc(empDb, "business_snapshots", "biz_a"), { business_id: "biz_a", cash: 0 }));
    await assertFails(setDoc(doc(empDb, "invoices", "inv_fake"), { business_id: "biz_a", totalAmount: 100, status: "DRAFT" }));
  });

  it("G17A2-P1-02: enforces AUDITOR strictly read-only on snapshots and invoices, and denies cross-tenant reads", async () => {
    const audDb = testEnv.authenticatedContext("uid_aud_a", {
      role: "AUDITOR",
      business_id: "biz_a",
    }).firestore();

    // Reads on own tenant ALLOWED
    await assertSucceeds(getDoc(doc(audDb, "financial_snapshots", "fs_a")));
    await assertSucceeds(getDoc(doc(audDb, "analytics_snapshots", "as_a")));
    await assertSucceeds(getDoc(doc(audDb, "business_snapshots", "biz_a")));
    await assertSucceeds(getDoc(doc(audDb, "invoices", "inv_a")));
    await assertSucceeds(getDoc(doc(audDb, "businesses", "biz_a", "invoices", "binv_a")));

    // Cross-tenant reads DENIED
    await assertFails(getDoc(doc(audDb, "financial_snapshots", "fs_b")));
    await assertFails(getDoc(doc(audDb, "invoices", "inv_b")));

    // ALL writes DENIED for AUDITOR (including invoices!)
    await assertFails(setDoc(doc(audDb, "invoices", "inv_aud_new"), { business_id: "biz_a", totalAmount: 100, status: "DRAFT" }));
    await assertFails(updateDoc(doc(audDb, "invoices", "inv_a"), { totalAmount: 200 }));
    await assertFails(deleteDoc(doc(audDb, "invoices", "inv_a")));
    await assertFails(setDoc(doc(audDb, "businesses", "biz_a", "invoices", "binv_new"), { business_id: "biz_a", totalAmount: 100 }));
    await assertFails(setDoc(doc(audDb, "business_snapshots", "biz_a"), { business_id: "biz_a", cash: 1 }));
  });

  it("G17A2-P1-01/02: allows ACCOUNTANT finance reads & invoice writes, denies admin snapshot writes, preserves OWNER & SUPER_ADMIN", async () => {
    const accDb = testEnv.authenticatedContext("uid_acc_a", {
      role: "ACCOUNTANT",
      business_id: "biz_a",
    }).firestore();

    await assertSucceeds(getDoc(doc(accDb, "financial_snapshots", "fs_a")));
    await assertSucceeds(getDoc(doc(accDb, "invoices", "inv_a")));
    await assertSucceeds(setDoc(doc(accDb, "invoices", "inv_acc_1"), { business_id: "biz_a", totalAmount: 3000, status: "DRAFT" }));
    // ACCOUNTANT must NOT inherit MANAGER/OWNER admin writes on business_snapshots or analytics_snapshots
    await assertFails(setDoc(doc(accDb, "business_snapshots", "biz_a"), { business_id: "biz_a", cash: 999 }));
    await assertFails(setDoc(doc(accDb, "analytics_snapshots", "as_new"), { business_id: "biz_a", kpi: 2 }));

    const ownerDb = testEnv.authenticatedContext("uid_owner_a", {
      role: "OWNER",
      business_id: "biz_a",
    }).firestore();
    await assertSucceeds(setDoc(doc(ownerDb, "business_snapshots", "biz_a"), { business_id: "biz_a", cash: 55000 }));
    await assertFails(getDoc(doc(ownerDb, "financial_snapshots", "fs_b")));

    const superDb = testEnv.authenticatedContext("uid_sa", {
      role: "SUPER_ADMIN",
      superAdmin: true,
    }).firestore();
    await assertSucceeds(getDoc(doc(superDb, "financial_snapshots", "fs_b")));
  });
});
