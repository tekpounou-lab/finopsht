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
import { doc, setDoc, collection, getDocs, query, where, orderBy, limit } from "firebase/firestore";

const PROJECT_ID = "demo-finops-till03e";

function resolveEmulatorHost(): { host: string; port: number } {
  const raw = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8088").trim();
  const idx = raw.lastIndexOf(":");
  if (idx > 0) {
    const host = raw.slice(0, idx);
    const port = Number(raw.slice(idx + 1));
    if (host && Number.isFinite(port) && port > 0) return { host, port };
  }
  return { host: "127.0.0.1", port: 8088 };
}

describe("GATE TILL-03E — customer_transfers Branch-Scoped Queries vs Real TILL-02C Firestore Rules", () => {
  let testEnv: RulesTestEnvironment;
  const BIZ_A = "biz_a";
  const BIZ_B = "biz_b";

  beforeAll(async () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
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
      await setDoc(doc(db, "businesses", BIZ_A), { id: BIZ_A, ownerId: "uid_owner_a" });
      await setDoc(doc(db, "businesses", BIZ_B), { id: BIZ_B, ownerId: "uid_owner_b" });

      for (const u of [
        { uid: "uid_owner_a", role: "OWNER", business_id: BIZ_A, status: "ACTIVE" },
        { uid: "uid_manager_a", role: "MANAGER", business_id: BIZ_A, branch_id: "br_a", authorizedBranchIds: ["br_a"], status: "ACTIVE" },
        { uid: "uid_mht_scoped_a", role: "MASTER_HEAD_TELLER", business_id: BIZ_A, authorizedBranchIds: ["br_a"], status: "ACTIVE" },
        { uid: "uid_mht_all_a", role: "MASTER_HEAD_TELLER", business_id: BIZ_A, status: "ACTIVE" },
        { uid: "uid_ht_a", role: "HEAD_TELLER", business_id: BIZ_A, branch_id: "br_a", status: "ACTIVE" },
        { uid: "uid_senior_a", role: "SENIOR_TELLER", business_id: BIZ_A, branch_id: "br_a", status: "ACTIVE" },
        { uid: "uid_junior_a", role: "JUNIOR_TELLER", business_id: BIZ_A, branch_id: "br_a", status: "ACTIVE" },
        { uid: "uid_owner_b", role: "OWNER", business_id: BIZ_B, status: "ACTIVE" }
      ]) {
        await setDoc(doc(db, "users", u.uid), u);
      }

      await setDoc(doc(db, "customer_transfers", "ct_a"), {
        id: "ct_a",
        business_id: BIZ_A,
        branch_id: "br_a",
        reference: "TRF-AAA-111",
        status: "READY_FOR_PAYOUT",
        created_at: "2026-12-23T10:00:00Z"
      });
      await setDoc(doc(db, "customer_transfers", "ct_b"), {
        id: "ct_b",
        business_id: BIZ_A,
        branch_id: "br_b",
        reference: "TRF-BBB-222",
        status: "READY_FOR_PAYOUT",
        created_at: "2026-12-23T11:00:00Z"
      });
      await setDoc(doc(db, "customer_transfers", "ct_bizb"), {
        id: "ct_bizb",
        business_id: BIZ_B,
        branch_id: "br_a",
        reference: "TRF-ZZZ-999",
        status: "READY_FOR_PAYOUT",
        created_at: "2026-12-23T12:00:00Z"
      });
    });
  });

  function dbFor(uid: string) {
    return testEnv.authenticatedContext(uid, { email: `${uid}@test.finops`, email_verified: true }).firestore();
  }

  it("unscoped getByReference query FAILS for branch-scoped roles and allowlisted MASTER_HEAD_TELLER under TILL-02C rules", async () => {
    for (const uid of ["uid_manager_a", "uid_mht_scoped_a", "uid_ht_a", "uid_senior_a", "uid_junior_a"]) {
      const db = dbFor(uid);
      await assertFails(
        getDocs(query(collection(db, "customer_transfers"), where("business_id", "==", BIZ_A), where("reference", "==", "TRF-AAA-111"), limit(1)))
      );
    }
  });

  it("branch-scoped getByReference and getRecent SUCCEED for authorized branch and FAIL for foreign branch/tenant", async () => {
    for (const uid of ["uid_manager_a", "uid_mht_scoped_a", "uid_ht_a", "uid_senior_a", "uid_junior_a"]) {
      const db = dbFor(uid);
      const okRef = await assertSucceeds(
        getDocs(
          query(
            collection(db, "customer_transfers"),
            where("business_id", "==", BIZ_A),
            where("reference", "==", "TRF-AAA-111"),
            where("branch_id", "==", "br_a"),
            limit(1)
          )
        )
      );
      expect(okRef.docs.map((d) => d.id)).toEqual(["ct_a"]);

      const okRecent = await assertSucceeds(
        getDocs(
          query(
            collection(db, "customer_transfers"),
            where("business_id", "==", BIZ_A),
            where("branch_id", "==", "br_a"),
            orderBy("created_at", "desc"),
            limit(20)
          )
        )
      );
      expect(okRecent.docs.map((d) => d.id)).toEqual(["ct_a"]);

      // Other branch denied
      await assertFails(
        getDocs(
          query(
            collection(db, "customer_transfers"),
            where("business_id", "==", BIZ_A),
            where("reference", "==", "TRF-BBB-222"),
            where("branch_id", "==", "br_b"),
            limit(1)
          )
        )
      );

      // Foreign tenant denied
      await assertFails(
        getDocs(
          query(
            collection(db, "customer_transfers"),
            where("business_id", "==", BIZ_B),
            where("reference", "==", "TRF-ZZZ-999"),
            where("branch_id", "==", "br_a"),
            limit(1)
          )
        )
      );
    }
  });

  it("tenant-wide OWNER and unscoped MASTER_HEAD_TELLER can lookup across branches in own tenant only", async () => {
    for (const uid of ["uid_owner_a", "uid_mht_all_a"]) {
      const db = dbFor(uid);
      const snap = await assertSucceeds(
        getDocs(query(collection(db, "customer_transfers"), where("business_id", "==", BIZ_A), where("reference", "==", "TRF-BBB-222"), limit(1)))
      );
      expect(snap.docs.map((d) => d.id)).toEqual(["ct_b"]);
      await assertFails(
        getDocs(query(collection(db, "customer_transfers"), where("business_id", "==", BIZ_B), where("reference", "==", "TRF-ZZZ-999"), limit(1)))
      );
    }
  });
});
