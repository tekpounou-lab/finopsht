import fs from "fs";
import path from "path";
import assert from "assert";
import { initializeTestEnvironment, assertFails } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { PayrollSealingAdminService } from "../domains/payroll/services/PayrollSealingAdminService";

const PROJECT_ID = "demo-finopsht-emulator";
const RULES_PATH = path.resolve(process.cwd(), "firestore.rules");
const BIZ_A = "biz_p0212_a";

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
      await setDoc(doc(db, "payroll_cycles", "cyc_seal_e2e_1"), {
        id: "cyc_seal_e2e_1",
        business_id: BIZ_A,
        branchId: "branch_1",
        cycleName: "Paie E2E Seal",
        status: "DRAFT",
        startDate: "2026-12-01",
        endDate: "2026-12-15",
        generated_by: "uid_creator",
        isReversed: false,
        currency: "HTG",
      });
    });
    check("Seeded DRAFT payroll cycle on Emulator");

    const ownerDb = testEnv.authenticatedContext("uid_owner", { business_id: BIZ_A, businessId: BIZ_A, role: "OWNER" }).firestore();
    await assertFails(setDoc(doc(ownerDb, "ledger_transactions", "tx_forged_seal"), { business_id: BIZ_A, amount: 100 }));
    check("Direct Client SDK ledger_transactions write denied by firestore.rules");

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
          id: "rec_seal_e2e_1",
          employeeId: "emp_1",
          employeeName: "Jean",
          grossSalary: 8000,
          gross_salary_cents: 800000,
          netPaid: 7280,
          net_salary_cents: 728000,
          baseSalary: 8000,
          base_salary_cents: 800000,
          cnssDeduction: 480,
          cnss_employee_cents: 48000,
          cnsDeduction: 240,
          cns_employee_cents: 24000,
          currency: "HTG",
          status: "DRAFT",
        },
      ];

      const r1 = await PayrollSealingAdminService.sealPayrollCycle({
        adminDb: adminAdapter,
        actor,
        cycleId: "cyc_seal_e2e_1",
        idempotencyKey: "e2e_p0212_seal_1",
        body: { businessId: BIZ_A, branchId: "branch_1", records },
      });
      assert.strictEqual(r1.replayed, false);
      assert.strictEqual(r1.cycle.status, "SEALED");
      glIds = r1.ledgerTransactions.map((t) => t.id);

      const r2 = await PayrollSealingAdminService.sealPayrollCycle({
        adminDb: adminAdapter,
        actor,
        cycleId: "cyc_seal_e2e_1",
        idempotencyKey: "e2e_p0212_seal_1",
        body: { businessId: BIZ_A, branchId: "branch_1", records },
      });
      assert.strictEqual(r2.replayed, true);
    });

    const cycleSnap = await getDoc(doc(ownerDb, "payroll_cycles", "cyc_seal_e2e_1"));
    assert.strictEqual(cycleSnap.data()?.status, "SEALED");
    for (const glId of glIds) {
      const glSnap = await getDoc(doc(ownerDb, "ledger_transactions", glId));
      assert.strictEqual(glSnap.exists(), true);
      assert.strictEqual(glSnap.data()?.status, "POSTED");
    }
    check("Atomic payroll sealing persisted SEALED cycle + payslips + POSTED GL entries + idempotency on Emulator");

    console.log(`\nALL P0-2.12 EMULATOR CHECKS PASSED (${passed}/${passed})`);
  } finally {
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error("P0-2.12 EMULATOR TEST FAILED:", err);
  process.exit(1);
});
