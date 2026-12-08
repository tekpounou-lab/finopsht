import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const RULES_PATH = path.resolve(process.cwd(), "firestore.rules");
const FIREBASE_JSON_PATH = path.resolve(process.cwd(), "firebase.json");

describe("P0-2.6 Functional Rules Readiness & Effective Rules Verification", () => {
  const rules = fs.readFileSync(RULES_PATH, "utf-8");

  it("1. Preserves strict P0-2.5 backend-owned write locks on all core financial collections", () => {
    const lockedCollections = [
      { name: "ledger_transactions", param: "txId" },
      { name: "cash_tills", param: "id" },
      { name: "branch_safes", param: "id" },
      { name: "till_sessions", param: "id" },
      { name: "internal_transfers", param: "id" },
      { name: "teller_transactions", param: "id" },
      { name: "customer_transfers", param: "id" },
      { name: "cash_transfers", param: "id" },
      { name: "payout_idempotency_locks", param: "id" },
      { name: "forensic_logs", param: "id" },
    ];

    for (const col of lockedCollections) {
      const regex = new RegExp(`match\\s+\\/${col.name}\\/\\{${col.param}\\}\\s*\\{([^}]+)\\}`, "s");
      const match = rules.match(regex);
      expect(match, `Missing match block for /${col.name}/{${col.param}}`).not.toBeNull();
      const block = match![1];
      expect(block).toMatch(/allow\s+(get|read)\s*:/);
      expect(block).toContain("isTenantScoped");
      expect(block).toMatch(/allow\s+(?:[^;]*,\s*)?create[^;]*:\s*if\s+false;/);
      expect(block).toMatch(/allow\s+(?:[^;]*,\s*)?update[^;]*:\s*if\s+false;/);
      expect(block).toMatch(/allow\s+(?:[^;]*,\s*)?delete[^;]*:\s*if\s+false;/);
    }
  });

  it("2. Locks idempotency_keys and ledger_reference_locks for both client reads and writes", () => {
    for (const col of ["idempotency_keys", "ledger_reference_locks"]) {
      const regex = new RegExp(`match\\s+\\/${col}\\/\\{id\\}\\s*\\{([^}]+)\\}`, "s");
      const match = rules.match(regex);
      expect(match, `Missing match block for /${col}/{id}`).not.toBeNull();
      const block = match![1];
      expect(block).toMatch(/allow\s+read,\s*write:\s*if\s+false;/);
      expect(block).not.toMatch(/allow\s+(get|list|read)\s*:/);
    }
  });

  it("3. Verifies the 6 related collections have explicit tenant-scoped rules without wildcard bypass", () => {
    // 1. cash_registers (P0-2.7 backend-owned)
    const cashRegisters = rules.match(/match\s+\/cash_registers\/\{id\}\s*\{([^}]+)\}/s);
    expect(cashRegisters).not.toBeNull();
    expect(cashRegisters![1]).toContain("isTenantScoped");
    expect(cashRegisters![1]).toMatch(/allow\s+create,\s*update,\s*delete:\s*if\s+false;/);

    // 2. cash_settlements (P0-2.7 backend-owned)
    const cashSettlements = rules.match(/match\s+\/cash_settlements\/\{id\}\s*\{([^}]+)\}/s);
    expect(cashSettlements).not.toBeNull();
    expect(cashSettlements![1]).toContain("isTenantScoped");
    expect(cashSettlements![1]).toMatch(/allow\s+create,\s*update,\s*delete:\s*if\s+false;/);

    // 3. financial_snapshots
    const financialSnapshots = rules.match(/match\s+\/financial_snapshots\/\{id\}\s*\{([^}]+)\}/s);
    expect(financialSnapshots).not.toBeNull();
    expect(financialSnapshots![1]).toContain("isTenantScoped");
    expect(financialSnapshots![1]).toContain("isTenantFinanceOrManager");
    expect(financialSnapshots![1]).toMatch(/allow\s+delete:\s*if\s+isSuperAdmin\(\);/);

    // 4. bank_reconciliations
    const bankReconciliations = rules.match(/match\s+\/bank_reconciliations\/\{id\}\s*\{([^}]+)\}/s);
    expect(bankReconciliations).not.toBeNull();
    expect(bankReconciliations![1]).toContain("isTenantScoped");
    expect(bankReconciliations![1]).toContain("isTenantFinanceOrManager");
    expect(bankReconciliations![1]).toMatch(/allow\s+delete:\s*if\s+isSuperAdmin\(\);/);

    // 5. audit_logs (immutable append-only)
    const auditLogs = rules.match(/match\s+\/audit_logs\/\{logId\}\s*\{([^}]+)\}/s);
    expect(auditLogs).not.toBeNull();
    expect(auditLogs![1]).toContain("isTenantScoped");
    expect(auditLogs![1]).toContain("canCreateAuditLog");
    expect(auditLogs![1]).toContain("allow update, delete: if false;");

    // 6. enterprise_audit_logs (immutable append-only, non-global)
    const enterpriseAuditLogs = rules.match(/match\s+\/enterprise_audit_logs\/\{id\}\s*\{([^}]+)\}/s);
    expect(enterpriseAuditLogs).not.toBeNull();
    expect(enterpriseAuditLogs![1]).toContain("isTenantScoped");
    expect(enterpriseAuditLogs![1]).toContain("canCreateAuditLog");
    expect(enterpriseAuditLogs![1]).toContain("allow update, delete: if false;");
  });

  it("4. Verifies catch-all wildcard denies all unmatched reads/writes and no permissive wildcard overrides financial collections", () => {
    expect(rules).toMatch(/match\s+\/\{document=\*\*\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;\s*\}/);
    // Ensure businesses subcollection wildcard does not override top-level financial collections
    // and explicitly excludes sensitive subcollections
    const subcolMatch = rules.match(/match\s+\/businesses\/\{businessId\}\/\{subcollection\}\/\{document=\*\*\}\s*\{([^}]+)\}/s);
    expect(subcolMatch).not.toBeNull();
    expect(subcolMatch![1]).toContain("subcollection != 'settings'");
    expect(subcolMatch![1]).toContain("subcollection != 'employees'");
    expect(subcolMatch![1]).toContain("subcollection != 'payroll_cycles'");
    expect(subcolMatch![1]).toContain("isTenantAdminOrManager(businessId)");
  });

  it("5. Verifies firebase.json points to firestore.rules and defines emulator ports", () => {
    const firebaseJson = JSON.parse(fs.readFileSync(FIREBASE_JSON_PATH, "utf-8"));
    const firestoreCfg = Array.isArray(firebaseJson.firestore) ? firebaseJson.firestore[0] : firebaseJson.firestore;
    expect(firestoreCfg).toBeDefined();
    expect(firestoreCfg.rules).toBe("firestore.rules");
    expect(firestoreCfg.database).toBeTruthy();
    expect(firebaseJson.emulators?.firestore?.port).toBe(8088);
    expect(firebaseJson.emulators?.auth?.port).toBe(9099);
  });
});
