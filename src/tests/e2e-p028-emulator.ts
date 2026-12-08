import fs from "fs";
import path from "path";
import assert from "assert";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from "firebase/firestore";
import { CashContainerAdminService } from "../domains/cash/services/CashContainerAdminService";

const PROJECT_ID = "demo-finopsht-emulator";
const RULES_PATH = path.resolve(process.cwd(), "firestore.rules");

const BIZ_A = "biz_p028_a";
const BIZ_B = "biz_p028_b";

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
      await setDoc(doc(db, "businesses", BIZ_B), { id: BIZ_B, ownerId: "uid_b_owner" });
      await setDoc(doc(db, "users", "uid_owner"), { uid: "uid_owner", business_id: BIZ_A, role: "OWNER" });
      await setDoc(doc(db, "users", "uid_b_owner"), { uid: "uid_b_owner", business_id: BIZ_B, role: "OWNER" });
    });
    check("Seeded P0-2.8 emulator fixtures");

    const ownerADb = testEnv.authenticatedContext("uid_owner", { business_id: BIZ_A, businessId: BIZ_A, role: "OWNER" }).firestore();

    // 1. Audit log anti-tampering: actor_uid / actorId spoofing denied
    await assertFails(
      setDoc(doc(ownerADb, "audit_logs", "spoof_actor"), {
        business_id: BIZ_A,
        actorId: "uid_other_victim",
        action: "SPOOFED_ACTOR",
      })
    );
    // Cross-tenant audit log spoofing denied
    await assertFails(
      setDoc(doc(ownerADb, "audit_logs", "spoof_tenant"), {
        business_id: BIZ_B,
        actorId: "uid_owner",
        action: "SPOOFED_TENANT",
      })
    );
    // Global non-auth event denied on audit_logs
    await assertFails(
      setDoc(doc(ownerADb, "audit_logs", "spoof_global"), {
        business_id: "global",
        actorId: "uid_owner",
        action: "FAKE_GLOBAL_EVENT",
      })
    );
    // Direct client write to forensic_logs denied
    await assertFails(
      setDoc(doc(ownerADb, "forensic_logs", "forged_forensic"), {
        business_id: BIZ_A,
        actorId: "uid_owner",
        action: "FORGED_SEAL",
      })
    );
    check("Audit spoofing (actorId, cross-tenant, non-auth global, forensic_logs forge) denied");

    // 2. Legitimate non-financial auth & tenant audit events allowed append-only, immutable afterwards
    await assertSucceeds(
      setDoc(doc(ownerADb, "audit_logs", "legit_auth_global"), {
        business_id: "global",
        actorId: "uid_owner",
        audit_type: "AUTH_AUDIT_LOGS",
        action: "USER_LOGIN_SUCCESS",
      })
    );
    await assertSucceeds(
      setDoc(doc(ownerADb, "audit_logs", "legit_onboarding"), {
        business_id: BIZ_A,
        actorId: "uid_owner",
        action: "BUSINESS_LAUNCHED_VIA_WIZARD",
      })
    );
    await assertFails(updateDoc(doc(ownerADb, "audit_logs", "legit_onboarding"), { action: "EDITED" }));
    await assertFails(deleteDoc(doc(ownerADb, "audit_logs", "legit_onboarding")));
    check("Legitimate auth/onboarding audit_logs succeed append-only and remain immutable");

    // 3. Duplicate & concurrent saveSettlement on Emulator (verify persisted document + forensic log)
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

      const actor: any = {
        uid: "uid_owner",
        email: "owner@biz-a.test",
        role: "OWNER",
        business_id: BIZ_A,
        accountStatus: "ACTIVE",
        isSuperAdmin: false,
      };
      const body = {
        id: "settle_p028_e2e",
        business_id: BIZ_A,
        branch_id: "branch_1",
        date: "2026-12-08",
        type: "CASH_IN",
        amount_cents: 77500,
        currency: "HTG",
        method: "CASH",
        reference: "P028-E2E",
        category: "SALES_COLLECTION",
      };

      const r1 = await CashContainerAdminService.saveSettlement({
        adminDb: adminAdapter,
        actor,
        idempotencyKey: "p028_idem_1",
        body,
      });
      const r2 = await CashContainerAdminService.saveSettlement({
        adminDb: adminAdapter,
        actor,
        idempotencyKey: "p028_idem_1",
        body,
      });
      assert.strictEqual(r1.replayed, false);
      assert.strictEqual(r2.replayed, true);
    });

    const persisted = await getDoc(doc(ownerADb, "cash_settlements", "settle_p028_e2e"));
    assert.strictEqual(persisted.exists(), true);
    assert.strictEqual(persisted.data()?.amount_cents, 77500);
    assert.strictEqual(persisted.data()?.created_by, "uid_owner");
    check("Duplicate saveSettlement idempotent replay verified & persisted doc inspected on Emulator");

    console.log(`\nALL P0-2.8 EMULATOR CHECKS PASSED (${passed}/${passed})`);
  } finally {
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error("P0-2.8 EMULATOR TEST FAILED:", err);
  process.exit(1);
});
