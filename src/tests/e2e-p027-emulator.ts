import fs from "fs";
import path from "path";
import assert from "assert";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from "firebase/firestore";
import { CashContainerAdminService } from "../domains/cash/services/CashContainerAdminService";

const PROJECT_ID = "demo-finopsht-emulator";
const RULES_PATH = path.resolve(process.cwd(), "firestore.rules");

const BIZ_A = "biz_p027_a";
const BIZ_B = "biz_p027_b";
const BRANCH_1 = "branch_p027_1";
const BRANCH_2 = "branch_p027_2";

const ROLES = [
  "OWNER",
  "MASTER_HEAD_TELLER",
  "HEAD_TELLER",
  "MANAGER",
  "ACCOUNTANT",
  "SENIOR_TELLER",
  "JUNIOR_TELLER",
  "AUDITOR",
] as const;

async function main() {
  const rules = fs.readFileSync(RULES_PATH, "utf-8");
  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: "127.0.0.1",
      port: 8088,
      rules,
    },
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
      await setDoc(doc(db, "businesses", BIZ_A), { id: BIZ_A, name: "Tenant A", ownerId: "uid_owner" });
      await setDoc(doc(db, "businesses", BIZ_B), { id: BIZ_B, name: "Tenant B", ownerId: "uid_b_owner" });

      for (const role of ROLES) {
        const uid = `uid_${role.toLowerCase()}`;
        await setDoc(doc(db, "users", uid), {
          uid,
          business_id: BIZ_A,
          businessId: BIZ_A,
          branch_id: BRANCH_1,
          branchId: BRANCH_1,
          role,
        });
      }
      await setDoc(doc(db, "users", "uid_branch2_teller"), {
        uid: "uid_branch2_teller",
        business_id: BIZ_A,
        businessId: BIZ_A,
        branch_id: BRANCH_2,
        branchId: BRANCH_2,
        role: "JUNIOR_TELLER",
      });
      await setDoc(doc(db, "users", "uid_tenant_b"), {
        uid: "uid_tenant_b",
        business_id: BIZ_B,
        businessId: BIZ_B,
        role: "OWNER",
      });

      await setDoc(doc(db, "cash_registers", "reg_b1"), { id: "reg_b1", business_id: BIZ_A, branch_id: BRANCH_1 });
      await setDoc(doc(db, "cash_settlements", "settle_b1"), { id: "settle_b1", business_id: BIZ_A, amount_cents: 5000 });
      await setDoc(doc(db, "financial_snapshots", "snap_b1"), { id: "snap_b1", business_id: BIZ_A, generatedAt: "2026-12-08T00:00:00Z" });
      await setDoc(doc(db, "bank_reconciliations", "rec_b1"), { id: "rec_b1", business_id: BIZ_A, status: "OPEN" });
      await setDoc(doc(db, "audit_logs", "alog_b1"), { id: "alog_b1", business_id: BIZ_A, action: "TEST_ACTION" });
      await setDoc(doc(db, "enterprise_audit_logs", "elog_b1"), { id: "elog_b1", business_id: BIZ_A, action: "WF_TEST" });
    });
    check("Seeded P0-2.7 multi-tenant and multi-branch fixtures");

    // 1. Client SDK write lockdown on cash_registers & cash_settlements (even for OWNER/MANAGER)
    const ownerDb = testEnv.authenticatedContext("uid_owner", { business_id: BIZ_A, businessId: BIZ_A, role: "OWNER" }).firestore();
    const managerDb = testEnv.authenticatedContext("uid_manager", { business_id: BIZ_A, businessId: BIZ_A, branch_id: BRANCH_1, role: "MANAGER" }).firestore();

    for (const [col, existingId] of [["cash_registers", "reg_b1"], ["cash_settlements", "settle_b1"]] as const) {
      await assertFails(setDoc(doc(ownerDb, col, `${col}_new`), { business_id: BIZ_A }));
      await assertFails(updateDoc(doc(ownerDb, col, existingId), { tampered: true }));
      await assertFails(deleteDoc(doc(ownerDb, col, existingId)));
      await assertFails(setDoc(doc(managerDb, col, `${col}_mgr`), { business_id: BIZ_A }));
    }
    check("cash_registers and cash_settlements deny ALL client create/update/delete even for OWNER and MANAGER");

    // 2. Role read scoping across 8 roles + branch-2 + cross-tenant
    for (const role of ROLES) {
      const rdb = testEnv.authenticatedContext(`uid_${role.toLowerCase()}`, {
        business_id: BIZ_A,
        businessId: BIZ_A,
        branch_id: BRANCH_1,
        role,
      }).firestore();
      await assertSucceeds(getDoc(doc(rdb, "cash_registers", "reg_b1")));
      await assertSucceeds(getDoc(doc(rdb, "cash_settlements", "settle_b1")));
      await assertSucceeds(getDoc(doc(rdb, "financial_snapshots", "snap_b1")));
      await assertSucceeds(getDoc(doc(rdb, "bank_reconciliations", "rec_b1")));
      await assertSucceeds(getDoc(doc(rdb, "audit_logs", "alog_b1")));
      await assertSucceeds(getDoc(doc(rdb, "enterprise_audit_logs", "elog_b1")));
    }
    check("All 8 roles in Tenant A can read the 6 collections within tenant scope");

    // Same tenant, other branch (branch 2) — tenant-scoped read succeeds, no write privilege
    const branch2Db = testEnv.authenticatedContext("uid_branch2_teller", {
      business_id: BIZ_A,
      businessId: BIZ_A,
      branch_id: BRANCH_2,
      role: "JUNIOR_TELLER",
    }).firestore();
    await assertSucceeds(getDoc(doc(branch2Db, "cash_settlements", "settle_b1")));
    await assertFails(setDoc(doc(branch2Db, "cash_settlements", "settle_b2"), { business_id: BIZ_A }));
    check("Same tenant other branch: tenant read works, client writes denied");

    // Cross-tenant denied on all 6 collections
    const tenantBDb = testEnv.authenticatedContext("uid_tenant_b", { business_id: BIZ_B, businessId: BIZ_B, role: "OWNER" }).firestore();
    for (const [col, id] of [
      ["cash_registers", "reg_b1"],
      ["cash_settlements", "settle_b1"],
      ["financial_snapshots", "snap_b1"],
      ["bank_reconciliations", "rec_b1"],
      ["audit_logs", "alog_b1"],
      ["enterprise_audit_logs", "elog_b1"],
    ] as const) {
      await assertFails(getDoc(doc(tenantBDb, col, id)));
    }
    check("Cross-tenant reads denied on all 6 collections");

    // 3. AUDITOR strictly read-only on all 6 collections
    const auditorDb = testEnv.authenticatedContext("uid_auditor", { business_id: BIZ_A, businessId: BIZ_A, role: "AUDITOR" }).firestore();
    await assertFails(setDoc(doc(auditorDb, "cash_registers", "reg_aud"), { business_id: BIZ_A }));
    await assertFails(setDoc(doc(auditorDb, "cash_settlements", "settle_aud"), { business_id: BIZ_A }));
    await assertFails(setDoc(doc(auditorDb, "financial_snapshots", "snap_aud"), { business_id: BIZ_A }));
    await assertFails(setDoc(doc(auditorDb, "bank_reconciliations", "rec_aud"), { business_id: BIZ_A }));
    check("AUDITOR denied writes on cash_registers, cash_settlements, financial_snapshots, bank_reconciliations");

    // 4. Audit logs immutability
    await assertFails(updateDoc(doc(ownerDb, "audit_logs", "alog_b1"), { action: "TAMPER" }));
    await assertFails(deleteDoc(doc(ownerDb, "audit_logs", "alog_b1")));
    await assertFails(updateDoc(doc(ownerDb, "enterprise_audit_logs", "elog_b1"), { action: "TAMPER" }));
    await assertFails(deleteDoc(doc(ownerDb, "enterprise_audit_logs", "elog_b1")));
    check("audit_logs and enterprise_audit_logs enforce append-only immutability (update/delete denied)");

    // 5. Real Admin persistence via CashContainerAdminService.saveSettlement (using testEnv Admin SDK context)
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      // Simulate Admin SDK write via CashContainerAdminService with a minimal adapter backed by ctx.firestore()
      const adminAdapter: any = {
        collection: (c: string) => ({
          doc: (id: string) => doc(ctx.firestore(), c, id),
        }),
        runTransaction: async (fn: (tx: any) => Promise<any>) => {
          const pendingWrites: Promise<void>[] = [];
          const tx = {
            get: async (ref: any) => {
              const s = await getDoc(ref);
              return { exists: s.exists(), id: s.id, data: () => s.data() };
            },
            set: (ref: any, data: any, opts?: any) => {
              pendingWrites.push(setDoc(ref, data, opts || {}));
            },
          };
          const out = await fn(tx);
          await Promise.all(pendingWrites);
          return out;
        },
      };
      const res = await CashContainerAdminService.saveSettlement({
        adminDb: adminAdapter,
        actor: {
          uid: "uid_accountant",
          email: "acc@biz-a.test",
          role: "ACCOUNTANT",
          business_id: BIZ_A,
          accountStatus: "ACTIVE",
          isSuperAdmin: false,
        } as any,
        idempotencyKey: "e2e_settle_p027_1",
        body: {
          id: "settle_e2e_p027",
          business_id: BIZ_A,
          date: "2026-12-08",
          type: "CASH_IN",
          amount_cents: 42000,
          currency: "HTG",
          method: "CASH",
          reference: "E2E-001",
          category: "SALES_COLLECTION",
        },
      });
      assert.strictEqual(res.replayed, false);
    });
    const persisted = await getDoc(doc(ownerDb, "cash_settlements", "settle_e2e_p027"));
    assert.strictEqual(persisted.exists(), true);
    assert.strictEqual(persisted.data()?.amount_cents, 42000);
    check("CashContainerAdminService.saveSettlement persisted to Emulator and readable by tenant OWNER");

    console.log(`\nALL P0-2.7 EMULATOR CHECKS PASSED (${passed}/${passed})`);
  } finally {
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error("P0-2.7 EMULATOR TEST FAILED:", err);
  process.exit(1);
});
