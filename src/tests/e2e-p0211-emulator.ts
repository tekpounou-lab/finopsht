import fs from "fs";
import path from "path";
import assert from "assert";
import { initializeTestEnvironment, assertFails } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { PayrollReversalAdminService } from "../domains/payroll/services/PayrollReversalAdminService";

const PROJECT_ID = "demo-finopsht-emulator";
const RULES_PATH = path.resolve(process.cwd(), "firestore.rules");
const BIZ_A = "biz_p0211_a";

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
      await setDoc(doc(db, "payroll_cycles", "cyc_e2e_1"), {
        id: "cyc_e2e_1",
        business_id: BIZ_A,
        branchId: "branch_1",
        cycleName: "Paie E2E",
        status: "SEALED",
        startDate: "2026-12-01",
        endDate: "2026-12-15",
        generated_by: "uid_creator",
        isReversed: false,
        currency: "HTG",
      });
    });
    check("Seeded SEALED payroll cycle on Emulator");

    const ownerDb = testEnv.authenticatedContext("uid_owner", { business_id: BIZ_A, businessId: BIZ_A, role: "OWNER" }).firestore();
    await assertFails(setDoc(doc(ownerDb, "ledger_transactions", "tx_forged_payroll"), { business_id: BIZ_A, amount: 100 }));
    check("Direct Client SDK ledger_transactions write denied by firestore.rules");

    let reversalCycleId = "";
    let glIds: string[] = [];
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

      const actor: any = { uid: "uid_owner", role: "OWNER", business_id: BIZ_A, accountStatus: "ACTIVE", isSuperAdmin: false };
      const records: any[] = [
        {
          id: "rec_e2e_1",
          employeeId: "emp_1",
          employeeName: "Alice",
          grossSalary: 5000,
          gross_salary_cents: 500000,
          netPaid: 4500,
          net_salary_cents: 450000,
          baseSalary: 5000,
          base_salary_cents: 500000,
          cnssDeduction: 300,
          cnss_employee_cents: 30000,
          cnsDeduction: 200,
          cns_employee_cents: 20000,
          status: "SEALED",
        },
      ];

      const r1 = await PayrollReversalAdminService.reversePayrollCycle({
        adminDb: adminAdapter,
        actor,
        cycleId: "cyc_e2e_1",
        idempotencyKey: "e2e_p0211_idem_1",
        body: { businessId: BIZ_A, branchId: "branch_1", records },
      });
      assert.strictEqual(r1.replayed, false);
      reversalCycleId = r1.reversalCycle.id;
      glIds = r1.reversalTransactions.map((t) => t.id);

      // Replay with same key
      const r2 = await PayrollReversalAdminService.reversePayrollCycle({
        adminDb: adminAdapter,
        actor,
        cycleId: "cyc_e2e_1",
        idempotencyKey: "e2e_p0211_idem_1",
        body: { businessId: BIZ_A, branchId: "branch_1", records },
      });
      assert.strictEqual(r2.replayed, true);
    });

    const origSnap = await getDoc(doc(ownerDb, "payroll_cycles", "cyc_e2e_1"));
    assert.strictEqual(origSnap.data()?.isReversed, true);
    assert.strictEqual(origSnap.data()?.reversalCycleId, reversalCycleId);
    for (const glId of glIds) {
      const glSnap = await getDoc(doc(ownerDb, "ledger_transactions", glId));
      assert.strictEqual(glSnap.exists(), true);
    }
    check("Atomic payroll reversal persisted cycle + GL entries on Emulator and idempotent replay verified");

    console.log(`\nALL P0-2.11 EMULATOR CHECKS PASSED (${passed}/${passed})`);
  } finally {
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error("P0-2.11 EMULATOR TEST FAILED:", err);
  process.exit(1);
});
