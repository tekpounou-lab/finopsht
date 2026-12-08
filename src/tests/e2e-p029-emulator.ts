import fs from "fs";
import path from "path";
import assert from "assert";
import { initializeTestEnvironment, assertFails } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { LedgerAdminService } from "../domains/accounting/services/LedgerAdminService";

const PROJECT_ID = "demo-finopsht-emulator";
const RULES_PATH = path.resolve(process.cwd(), "firestore.rules");
const BIZ_A = "biz_p029_a";

async function main() {
  const rules = fs.readFileSync(RULES_PATH, "utf-8");
  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { host: "127.0.0.1", port: 8088, rules },
  });

  let passed = 0;
  const check = (name: string) => {
    passed++;
    console.log(`PASS [${passed}]: ${name}`);
  };

  try {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "businesses", BIZ_A), { id: BIZ_A, ownerId: "uid_owner" });
      await setDoc(doc(db, "users", "uid_owner"), { uid: "uid_owner", business_id: BIZ_A, role: "OWNER" });
      await setDoc(doc(db, "ledger_transactions", "tx_draft_e2e"), {
        id: "tx_draft_e2e",
        business_id: BIZ_A,
        branchId: "branch_1",
        departmentId: "",
        status: "DRAFT",
        amount: 2500,
      });
      await setDoc(doc(db, "ledger_transactions", "tx_posted_e2e"), {
        id: "tx_posted_e2e",
        business_id: BIZ_A,
        branchId: "branch_1",
        departmentId: "dept_old",
        status: "POSTED",
        amount: 9000,
      });
    });
    check("Seeded P0-2.9 draft & posted ledger_transactions on Emulator");

    // 1. Direct Client SDK write to ledger_transactions fails (even OWNER)
    const ownerDb = testEnv.authenticatedContext("uid_owner", { business_id: BIZ_A, businessId: BIZ_A, role: "OWNER" }).firestore();
    await assertFails(updateDoc(doc(ownerDb, "ledger_transactions", "tx_draft_e2e"), { departmentId: "dept_hack" }));
    check("Direct Client SDK updateDoc on ledger_transactions denied by firestore.rules");

    // 2. Backend repairAttribution succeeds on DRAFT, rejects POSTED
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const adminAdapter: any = {
        collection: (c: string) => ({ doc: (id: string) => doc(ctx.firestore(), c, id) }),
        runTransaction: async (fn: (tx: any) => Promise<any>) => {
          const pending: Promise<void>[] = [];
          const tx = {
            get: async (ref: any) => {
              const s = await getDoc(ref);
              return { exists: s.exists(), id: s.id, data: () => s.data() };
            },
            set: (ref: any, data: any, opts?: any) => {
              pending.push(setDoc(ref, data, opts || {}));
            },
          };
          const out = await fn(tx);
          await Promise.all(pending);
          return out;
        },
      };

      const ownerActor: any = { uid: "uid_owner", role: "OWNER", business_id: BIZ_A, accountStatus: "ACTIVE", isSuperAdmin: false };
      const r1 = await LedgerAdminService.repairAttribution({
        adminDb: adminAdapter,
        actor: ownerActor,
        txId: "tx_draft_e2e",
        idempotencyKey: "e2e_p029_repair_1",
        body: { businessId: BIZ_A, branchId: "branch_1", departmentId: "dept_ops" },
      });
      assert.strictEqual(r1.replayed, false);

      let rejectedPosted = false;
      try {
        await LedgerAdminService.repairAttribution({
          adminDb: adminAdapter,
          actor: ownerActor,
          txId: "tx_posted_e2e",
          idempotencyKey: "e2e_p029_repair_posted",
          body: { businessId: BIZ_A, branchId: "branch_1", departmentId: "dept_ops" },
        });
      } catch (e: any) {
        rejectedPosted = e?.code === "LEDGER_ENTRY_IMMUTABLE";
      }
      assert.strictEqual(rejectedPosted, true, "POSTED entry must be rejected with LEDGER_ENTRY_IMMUTABLE");
    });

    const repairedSnap = await getDoc(doc(ownerDb, "ledger_transactions", "tx_draft_e2e"));
    assert.strictEqual(repairedSnap.data()?.departmentId, "dept_ops");
    check("Backend repairAttribution persisted DRAFT repair and blocked POSTED mutation on Emulator");

    console.log(`\nALL P0-2.9 EMULATOR CHECKS PASSED (${passed}/${passed})`);
  } finally {
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error("P0-2.9 EMULATOR TEST FAILED:", err);
  process.exit(1);
});
