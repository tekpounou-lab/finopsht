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
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  getDocs,
  query,
  where
} from "firebase/firestore";

const PROJECT_ID = "demo-finops-till02c";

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

describe("GATE TILL-02C-BUILD — Firestore Rules Branch & Role-Scoped Cash/Till RBAC (Real Emulator)", () => {
  let testEnv: RulesTestEnvironment;

  const BIZ_A = "biz_a";
  const BIZ_B = "biz_b";

  beforeAll(async () => {
    const rulesPath = path.resolve(process.cwd(), "firestore.rules");
    const rules = fs.readFileSync(rulesPath, "utf8");
    const { host, port } = resolveEmulatorHost();

    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { rules, host, port }
    });
  }, 60000);

  afterAll(async () => {
    await testEnv?.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();

      await setDoc(doc(db, "businesses", BIZ_A), { id: BIZ_A, name: "Biz A", ownerId: "uid_owner_a" });
      await setDoc(doc(db, "businesses", BIZ_B), { id: BIZ_B, name: "Biz B", ownerId: "uid_owner_b" });

      const users: Array<Record<string, any>> = [
        { uid: "uid_owner_a", role: "OWNER", business_id: BIZ_A, branch_id: "br_a", status: "ACTIVE" },
        { uid: "uid_admin_a", role: "ADMIN", business_id: BIZ_A, branch_id: "br_a", status: "ACTIVE" },
        { uid: "uid_owner_b", role: "OWNER", business_id: BIZ_B, branch_id: "br_b", status: "ACTIVE" },
        { uid: "uid_accountant_a", role: "ACCOUNTANT", business_id: BIZ_A, status: "ACTIVE" },
        { uid: "uid_auditor_a", role: "AUDITOR", business_id: BIZ_A, status: "ACTIVE" },
        { uid: "uid_manager_a", role: "MANAGER", business_id: BIZ_A, branch_id: "br_a", authorizedBranchIds: ["br_a"], status: "ACTIVE" },
        { uid: "uid_mht_scoped_a", role: "MASTER_HEAD_TELLER", business_id: BIZ_A, authorizedBranchIds: ["br_a"], status: "ACTIVE" },
        { uid: "uid_mht_all_a", role: "MASTER_HEAD_TELLER", business_id: BIZ_A, status: "ACTIVE" },
        { uid: "uid_ht_a", role: "HEAD_TELLER", business_id: BIZ_A, branch_id: "br_a", status: "ACTIVE" },
        { uid: "uid_senior_a", role: "SENIOR_TELLER", business_id: BIZ_A, branch_id: "br_a", status: "ACTIVE" },
        { uid: "uid_junior_a", role: "JUNIOR_TELLER", business_id: BIZ_A, branch_id: "br_a", status: "ACTIVE" },
        { uid: "uid_junior_b", role: "JUNIOR_TELLER", business_id: BIZ_A, branch_id: "br_b", status: "ACTIVE" },
        { uid: "uid_emp_a", role: "EMPLOYEE", business_id: BIZ_A, branch_id: "br_a", status: "ACTIVE" },
        { uid: "uid_ht_c", role: "HEAD_TELLER", business_id: BIZ_A, branch_id: "br_c", status: "ACTIVE" }
      ];
      for (const u of users) {
        await setDoc(doc(db, "users", u.uid), u);
      }

      // Tills
      await setDoc(doc(db, "cash_tills", "till_a"), { id: "till_a", business_id: BIZ_A, branch_id: "br_a", currency: "HTG", balance_cents: 10000 });
      await setDoc(doc(db, "cash_tills", "till_b"), { id: "till_b", business_id: BIZ_A, branch_id: "br_b", currency: "HTG", balance_cents: 20000 });
      await setDoc(doc(db, "cash_tills", "till_biz_b"), { id: "till_biz_b", business_id: BIZ_B, branch_id: "br_b", currency: "HTG", balance_cents: 50000 });

      // Safes
      await setDoc(doc(db, "branch_safes", "safe_a"), { id: "safe_a", business_id: BIZ_A, branch_id: "br_a", currency: "HTG", balance_cents: 500000 });
      await setDoc(doc(db, "branch_safes", "safe_b"), { id: "safe_b", business_id: BIZ_A, branch_id: "br_b", currency: "HTG", balance_cents: 800000 });

      // Sessions
      await setDoc(doc(db, "till_sessions", "sess_a"), { id: "sess_a", business_id: BIZ_A, branch_id: "br_a", till_id: "till_a", status: "ACTIVE" });
      await setDoc(doc(db, "till_sessions", "sess_b"), { id: "sess_b", business_id: BIZ_A, branch_id: "br_b", till_id: "till_b", status: "ACTIVE" });

      // Teller transactions
      await setDoc(doc(db, "teller_transactions", "ttx_a"), { id: "ttx_a", business_id: BIZ_A, branch_id: "br_a", till_id: "till_a", amount_cents: 1000 });
      await setDoc(doc(db, "teller_transactions", "ttx_b"), { id: "ttx_b", business_id: BIZ_A, branch_id: "br_b", till_id: "till_b", amount_cents: 2000 });

      // Internal transfers (same-branch A, cross-branch A->B, unrelated C, historical without branch fields)
      await setDoc(doc(db, "internal_transfers", "trf_a_only"), {
        id: "trf_a_only",
        business_id: BIZ_A,
        branch_id: "br_a",
        source_branch_id: "br_a",
        destination_branch_id: "br_a",
        amount_cents: 5000,
        status: "PENDING_RECEIPT"
      });
      await setDoc(doc(db, "internal_transfers", "trf_a_to_b"), {
        id: "trf_a_to_b",
        business_id: BIZ_A,
        branch_id: "br_a",
        source_branch_id: "br_a",
        destination_branch_id: "br_b",
        amount_cents: 15000,
        status: "PENDING_RECEIPT"
      });
      await setDoc(doc(db, "internal_transfers", "trf_c_only"), {
        id: "trf_c_only",
        business_id: BIZ_A,
        branch_id: "br_c",
        source_branch_id: "br_c",
        destination_branch_id: "br_c",
        amount_cents: 7000,
        status: "PENDING_RECEIPT"
      });
      await setDoc(doc(db, "internal_transfers", "trf_legacy_nobranch"), {
        id: "trf_legacy_nobranch",
        business_id: BIZ_A,
        amount_cents: 9000,
        status: "EXECUTED"
      });

      // Other financial collections
      await setDoc(doc(db, "customer_transfers", "ctrf_a"), { id: "ctrf_a", business_id: BIZ_A, branch_id: "br_a", created_at: "2026-12-23T08:00:00Z" });
      await setDoc(doc(db, "customer_transfers", "ctrf_b"), { id: "ctrf_b", business_id: BIZ_A, branch_id: "br_b", created_at: "2026-12-23T08:00:00Z" });
      await setDoc(doc(db, "cash_settlements", "set_a"), { id: "set_a", business_id: BIZ_A, branch_id: "br_a" });
      await setDoc(doc(db, "cash_settlements", "set_b"), { id: "set_b", business_id: BIZ_A, branch_id: "br_b" });
      await setDoc(doc(db, "cash_movements", "mov_a"), { id: "mov_a", business_id: BIZ_A, branch_id: "br_a" });
      await setDoc(doc(db, "cash_closures", "clo_a"), { id: "clo_a", business_id: BIZ_A, branch_id: "br_a" });
      await setDoc(doc(db, "cash_registers", "reg_a"), { id: "reg_a", business_id: BIZ_A, branch_id: "br_a" });
      await setDoc(doc(db, "cash_transfers", "ctr_a"), { id: "ctr_a", business_id: BIZ_A, branch_id: "br_a" });

      // Ledger transactions
      await setDoc(doc(db, "ledger_transactions", "gl_a"), { id: "gl_a", business_id: BIZ_A, branch_id: "br_a", amount: 100 });
      await setDoc(doc(db, "ledger_transactions", "gl_b"), { id: "gl_b", business_id: BIZ_A, branch_id: "br_b", amount: 200 });

      // Forensic logs
      await setDoc(doc(db, "forensic_logs", "flog_a"), { id: "flog_a", business_id: BIZ_A, action: "CASH_TILL_CREATED" });
    });
  });

  function dbFor(uid: string, extraClaims: Record<string, any> = {}) {
    return testEnv.authenticatedContext(uid, {
      email: `${uid}@test.finops`,
      email_verified: true,
      ...extraClaims
    }).firestore();
  }

  it("1, 2 & 3: JUNIOR_TELLER and SENIOR_TELLER in branch A cannot read branch B tills, sessions, or teller transactions", async () => {
    for (const uid of ["uid_junior_a", "uid_senior_a"]) {
      const db = dbFor(uid);

      // Own branch allowed
      await assertSucceeds(getDoc(doc(db, "cash_tills", "till_a")));
      await assertSucceeds(getDoc(doc(db, "till_sessions", "sess_a")));
      await assertSucceeds(getDoc(doc(db, "teller_transactions", "ttx_a")));

      // Other branch strictly denied
      await assertFails(getDoc(doc(db, "cash_tills", "till_b")));
      await assertFails(getDoc(doc(db, "till_sessions", "sess_b")));
      await assertFails(getDoc(doc(db, "teller_transactions", "ttx_b")));
      await assertFails(getDoc(doc(db, "ledger_transactions", "gl_b")));

      // List filtered on branch B denied
      await assertFails(getDocs(query(collection(db, "cash_tills"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_b"))));
      await assertFails(getDocs(query(collection(db, "till_sessions"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_b"))));
      await assertFails(getDocs(query(collection(db, "teller_transactions"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_b"))));
    }
  });

  it("4 & 5: MANAGER authorized on branch A sees A only (denies B); OWNER sees A and B within tenant (denies foreign tenant)", async () => {
    const mgrDb = dbFor("uid_manager_a");
    await assertSucceeds(getDoc(doc(mgrDb, "cash_tills", "till_a")));
    await assertSucceeds(getDoc(doc(mgrDb, "branch_safes", "safe_a")));
    await assertSucceeds(getDoc(doc(mgrDb, "ledger_transactions", "gl_a")));
    await assertFails(getDoc(doc(mgrDb, "cash_tills", "till_b")));
    await assertFails(getDoc(doc(mgrDb, "branch_safes", "safe_b")));
    await assertFails(getDoc(doc(mgrDb, "ledger_transactions", "gl_b")));

    const ownerDb = dbFor("uid_owner_a");
    await assertSucceeds(getDoc(doc(ownerDb, "cash_tills", "till_a")));
    await assertSucceeds(getDoc(doc(ownerDb, "cash_tills", "till_b")));
    await assertSucceeds(getDoc(doc(ownerDb, "branch_safes", "safe_a")));
    await assertSucceeds(getDoc(doc(ownerDb, "branch_safes", "safe_b")));
    await assertFails(getDoc(doc(ownerDb, "cash_tills", "till_biz_b")));
  });

  it("6 & 7: AUDITOR has tenant read-only (incl. forensic); EMPLOYEE is denied all sensitive Cash/Till/Forensic collections", async () => {
    const audDb = dbFor("uid_auditor_a");
    await assertSucceeds(getDoc(doc(audDb, "cash_tills", "till_a")));
    await assertSucceeds(getDoc(doc(audDb, "cash_tills", "till_b")));
    await assertSucceeds(getDoc(doc(audDb, "branch_safes", "safe_a")));
    await assertSucceeds(getDoc(doc(audDb, "forensic_logs", "flog_a")));
    await assertFails(updateDoc(doc(audDb, "cash_tills", "till_a"), { balance_cents: 999 }));
    await assertFails(setDoc(doc(audDb, "forensic_logs", "flog_fake"), { business_id: BIZ_A }));

    const empDb = dbFor("uid_emp_a");
    for (const [col, id] of [
      ["cash_tills", "till_a"],
      ["branch_safes", "safe_a"],
      ["till_sessions", "sess_a"],
      ["teller_transactions", "ttx_a"],
      ["internal_transfers", "trf_a_only"],
      ["customer_transfers", "ctrf_a"],
      ["cash_settlements", "set_a"],
      ["cash_movements", "mov_a"],
      ["cash_closures", "clo_a"],
      ["cash_registers", "reg_a"],
      ["cash_transfers", "ctr_a"],
      ["forensic_logs", "flog_a"]
    ]) {
      await assertFails(getDoc(doc(empDb, col, id)));
    }
  });

  it("8: ALL teller roles (incl. HEAD_TELLER and MASTER_HEAD_TELLER) are denied direct branch_safes reads", async () => {
    for (const uid of ["uid_junior_a", "uid_senior_a", "uid_ht_a", "uid_mht_scoped_a", "uid_mht_all_a"]) {
      const db = dbFor(uid);
      await assertFails(getDoc(doc(db, "branch_safes", "safe_a")));
      await assertFails(getDocs(query(collection(db, "branch_safes"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_a"))));
    }
  });

  it("9: forensic_logs readable only by OWNER/ADMIN/AUDITOR/SUPER_ADMIN (denied to MANAGER, ACCOUNTANT, tellers, EMPLOYEE)", async () => {
    for (const uid of ["uid_owner_a", "uid_admin_a", "uid_auditor_a"]) {
      await assertSucceeds(getDoc(doc(dbFor(uid), "forensic_logs", "flog_a")));
    }
    for (const uid of ["uid_manager_a", "uid_accountant_a", "uid_mht_all_a", "uid_ht_a", "uid_junior_a", "uid_emp_a"]) {
      await assertFails(getDoc(doc(dbFor(uid), "forensic_logs", "flog_a")));
      await assertFails(getDocs(query(collection(dbFor(uid), "forensic_logs"), where("business_id", "==", BIZ_A))));
    }
  });

  it("10: cross-branch internal transfer visible to BOTH source (A) and destination (B) authorized actors, denied to unrelated branch (C)", async () => {
    const srcDb = dbFor("uid_ht_a");
    const dstDb = dbFor("uid_junior_b");
    const otherDb = dbFor("uid_ht_c");

    // Both A and B can get trf_a_to_b
    await assertSucceeds(getDoc(doc(srcDb, "internal_transfers", "trf_a_to_b")));
    await assertSucceeds(getDoc(doc(dstDb, "internal_transfers", "trf_a_to_b")));
    // Unrelated branch C denied
    await assertFails(getDoc(doc(otherDb, "internal_transfers", "trf_a_to_b")));

    // Scoped list queries matching source_branch_id / destination_branch_id succeed
    await assertSucceeds(
      getDocs(query(collection(srcDb, "internal_transfers"), where("business_id", "==", BIZ_A), where("source_branch_id", "==", "br_a")))
    );
    await assertSucceeds(
      getDocs(query(collection(dstDb, "internal_transfers"), where("business_id", "==", BIZ_A), where("destination_branch_id", "==", "br_b")))
    );
    // Other branch cannot list branch A's transfers
    await assertFails(
      getDocs(query(collection(otherDb, "internal_transfers"), where("business_id", "==", BIZ_A), where("source_branch_id", "==", "br_a")))
    );
  });

  it("11: ALL direct Client SDK create/update/delete writes are denied on financial collections even for OWNER", async () => {
    const ownerDb = dbFor("uid_owner_a");
    for (const [col, id] of [
      ["cash_tills", "till_a"],
      ["branch_safes", "safe_a"],
      ["till_sessions", "sess_a"],
      ["teller_transactions", "ttx_a"],
      ["internal_transfers", "trf_a_only"],
      ["customer_transfers", "ctrf_a"],
      ["cash_settlements", "set_a"],
      ["cash_movements", "mov_a"],
      ["cash_closures", "clo_a"],
      ["cash_registers", "reg_a"],
      ["cash_transfers", "ctr_a"],
      ["ledger_transactions", "gl_a"],
      ["forensic_logs", "flog_a"]
    ]) {
      await assertFails(setDoc(doc(ownerDb, col, `${id}_new`), { business_id: BIZ_A, branch_id: "br_a" }));
      await assertFails(updateDoc(doc(ownerDb, col, id), { tampered: true }));
      await assertFails(deleteDoc(doc(ownerDb, col, id)));
    }
  });

  it("12 & 13: unscoped list without branch_id fails for branch-scoped roles; branch-filtered list succeeds", async () => {
    const jrDb = dbFor("uid_junior_a");
    const mgrDb = dbFor("uid_manager_a");
    const mhtScopedDb = dbFor("uid_mht_scoped_a");

    // 12. Unscoped list MUST FAIL (rules are not filters)
    await assertFails(getDocs(query(collection(jrDb, "cash_tills"), where("business_id", "==", BIZ_A))));
    await assertFails(getDocs(query(collection(jrDb, "till_sessions"), where("business_id", "==", BIZ_A))));
    await assertFails(getDocs(query(collection(jrDb, "internal_transfers"), where("business_id", "==", BIZ_A))));
    await assertFails(getDocs(query(collection(mgrDb, "cash_tills"), where("business_id", "==", BIZ_A))));
    await assertFails(getDocs(query(collection(mhtScopedDb, "cash_tills"), where("business_id", "==", BIZ_A))));

    // 13. Branch-filtered list MUST SUCCEED
    const jrTills = await assertSucceeds(
      getDocs(query(collection(jrDb, "cash_tills"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_a")))
    );
    expect(jrTills.docs.map((d) => d.id)).toEqual(["till_a"]);

    const mgrSafes = await assertSucceeds(
      getDocs(query(collection(mgrDb, "branch_safes"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_a")))
    );
    expect(mgrSafes.docs.map((d) => d.id)).toEqual(["safe_a"]);

    const mhtScopedTills = await assertSucceeds(
      getDocs(query(collection(mhtScopedDb, "cash_tills"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_a")))
    );
    expect(mhtScopedTills.docs.map((d) => d.id)).toEqual(["till_a"]);
    await assertFails(
      getDocs(query(collection(mhtScopedDb, "cash_tills"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_b")))
    );

    // Unscoped MASTER_HEAD_TELLER (no authorizedBranchIds) keeps documented tenant-wide till read
    const mhtAllTills = await assertSucceeds(
      getDocs(query(collection(dbFor("uid_mht_all_a"), "cash_tills"), where("business_id", "==", BIZ_A)))
    );
    expect(mhtAllTills.docs.length).toBe(2);
  });

  it("14: adapted repository queries succeed for branch-scoped MANAGER and JUNIOR_TELLER without PERMISSION_DENIED", async () => {
    // Also test OWNER full tenant read + ACCOUNTANT ledger read
    const ownerDb = dbFor("uid_owner_a");
    const accDb = dbFor("uid_accountant_a");
    const jrDb = dbFor("uid_junior_a");

    const ownerTills = await assertSucceeds(getDocs(query(collection(ownerDb, "cash_tills"), where("business_id", "==", BIZ_A))));
    expect(ownerTills.size).toBe(2);

    const accGl = await assertSucceeds(getDocs(query(collection(accDb, "ledger_transactions"), where("business_id", "==", BIZ_A))));
    expect(accGl.size).toBe(2);

    const jrSettlements = await assertSucceeds(
      getDocs(query(collection(jrDb, "cash_settlements"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_a")))
    );
    expect(jrSettlements.docs.map((d) => d.id)).toEqual(["set_a"]);

    const jrTransfers = await assertSucceeds(
      getDocs(query(collection(jrDb, "customer_transfers"), where("business_id", "==", BIZ_A), where("branch_id", "==", "br_a")))
    );
    expect(jrTransfers.docs.map((d) => d.id)).toEqual(["ctrf_a"]);
  });

  it("15: historical internal_transfers lacking branch_id/source_branch_id/destination_branch_id fail closed for branch-scoped roles and remain readable for tenant-wide governance roles", async () => {
    for (const uid of ["uid_owner_a", "uid_admin_a", "uid_accountant_a", "uid_auditor_a"]) {
      await assertSucceeds(getDoc(doc(dbFor(uid), "internal_transfers", "trf_legacy_nobranch")));
    }
    for (const uid of ["uid_manager_a", "uid_ht_a", "uid_junior_a", "uid_junior_b", "uid_mht_scoped_a", "uid_emp_a"]) {
      await assertFails(getDoc(doc(dbFor(uid), "internal_transfers", "trf_legacy_nobranch")));
    }
    // Cross-tenant owner strictly denied
    await assertFails(getDoc(doc(dbFor("uid_owner_b"), "internal_transfers", "trf_legacy_nobranch")));
    await assertFails(getDoc(doc(dbFor("uid_owner_b"), "internal_transfers", "trf_a_to_b")));
  });
});
