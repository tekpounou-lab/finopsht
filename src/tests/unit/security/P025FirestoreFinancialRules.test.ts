import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

describe("FINOPS P0-2.5 — Firestore Financial Write Lockdown Rules", () => {
  const rulesPath = path.resolve(process.cwd(), "firestore.rules");
  const rules = fs.readFileSync(rulesPath, "utf8");

  const getMatchBlock = (collectionName: string): string => {
    const regex = new RegExp(`match\\s+\\/${collectionName}\\/\\{[^}]+\\}\\s*\\{([^}]+)\\}`, "s");
    const match = rules.match(regex);
    expect(match, `Missing match block for /${collectionName}`).not.toBeNull();
    return match![1];
  };

  it("denies all client create, update, and delete on ledger_transactions and restricts reads to authorized tenant roles or self records", () => {
    const block = getMatchBlock("ledger_transactions");
    expect(block).toContain("canReadLedgerTransaction(resource.data)");
    expect(block).toMatch(/allow create,\s*update,\s*delete:\s*if false;/);

    const helperMatch = rules.match(/function\s+canReadLedgerTransaction\s*\([^)]*\)\s*\{([\s\S]*?)\n\s*\}/);
    expect(helperMatch, "Missing canReadLedgerTransaction helper").not.toBeNull();
    const helperBody = helperMatch![1];
    expect(helperBody).toContain("getBusinessId(d)");
    expect(helperBody).toContain("isDocBusinessOwner(b)");
    expect(helperBody).toContain("'accountant'");
    expect(helperBody).toContain("'auditor'");
    expect(helperBody).toContain("'master_head_teller'");
    expect(helperBody).toContain("brOk");
    expect(helperBody).toContain("isSelfEmployeeRecord(d)");
  });

  it("denies all client create, update, and delete on cash_tills, branch_safes, and till_sessions", () => {
    for (const col of ["cash_tills", "till_sessions"]) {
      const block = getMatchBlock(col);
      expect(block).toContain("canReadCashDoc(resource.data)");
      expect(block).toMatch(/allow create,\s*update,\s*delete:\s*if false;/);
    }
    const safeBlock = getMatchBlock("branch_safes");
    expect(safeBlock).toContain("canReadBranchSafeDoc(resource.data)");
    expect(safeBlock).toMatch(/allow create,\s*update,\s*delete:\s*if false;/);
  });

  it("denies all client create, update, and delete on teller_transactions, internal_transfers, customer_transfers, and forensic_logs", () => {
    for (const col of ["teller_transactions", "internal_transfers", "customer_transfers"]) {
      const block = getMatchBlock(col);
      expect(block).toMatch(/allow create,\s*update,\s*delete:\s*if false;|allow create,\s*delete:\s*if false;/);
      if (col === "internal_transfers") {
        expect(block).toMatch(/allow update:\s*if false;/);
      }
    }
    const forensic = getMatchBlock("forensic_logs");
    expect(forensic).toMatch(/allow create:\s*if false;/);
    expect(forensic).toMatch(/allow update,\s*delete:\s*if false;/);
  });

  it("denies both client reads and writes on idempotency_keys and ledger_reference_locks", () => {
    const idem = getMatchBlock("idempotency_keys");
    expect(idem).toMatch(/allow read,\s*write:\s*if false;/);

    const refLocks = getMatchBlock("ledger_reference_locks");
    expect(refLocks).toMatch(/allow read,\s*write:\s*if false;/);
  });

  it("retains fail-closed catch-all rule", () => {
    expect(rules).toMatch(/match \/\{document=\*\*\}\s*\{\s*allow read,\s*write:\s*if false;\s*\}/s);
  });
});
