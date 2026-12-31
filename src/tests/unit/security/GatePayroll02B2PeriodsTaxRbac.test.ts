import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import {
  validateCanonicalDateOnly,
  extractCanonicalYear,
  validatePayrollPeriodRange,
  periodsOverlapInclusive,
  isDateInEffectiveRange,
  acquirePayrollPeriodLocksTransactional,
  releasePayrollPeriodLocksTransactional,
  isCycleActiveForOverlap,
  validateDecimalTaxRate,
  assertPolicyDoesNotAffectClosedCycles,
  createImmutablePolicySnapshot,
  canRolePerformPayrollAction,
  authorizePayrollAction,
  PayrollAction
} from "../../../domains/payroll/services/PayrollGovernanceEngine";
import { resolveTaxRatesForDate } from "../../../components/payroll/services/PayrollCalculationEngine";

function createTransactionalLockDb() {
  const store = new Map<string, Record<string, any>>();
  return {
    store,
    collection: (colName: string) => ({
      doc: (docId: string) => ({ id: docId, path: `${colName}/${docId}` })
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const staged: Array<{ path: string; data: Record<string, any>; merge: boolean }> = [];
      const tx = {
        get: async (ref: any) => {
          const data = store.get(ref.path);
          return { exists: !!data, id: ref.id, data: () => (data ? { ...data } : undefined) };
        },
        set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
          staged.push({ path: ref.path, data: { ...data }, merge: !!opts?.merge });
        }
      };
      const res = await fn(tx);
      for (const op of staged) {
        store.set(op.path, op.merge && store.has(op.path) ? { ...store.get(op.path)!, ...op.data } : op.data);
      }
      return res;
    }
  };
}

describe("GATE PAYROLL-02B2 — Periods, Tax Policy & RBAC Hardening", () => {
  describe("1. Lot 02B2-A — Canonical Date Normalization (YYYY-MM-DD, America/Port-au-Prince)", () => {
    it("1.1 Handles 2026-01-01 (no UTC-5 2025 shift), 2026-02-28, valid leap 2028-02-29, and rejects invalid 2026-02-29", () => {
      expect(validateCanonicalDateOnly("2026-01-01")).toBe("2026-01-01");
      expect(extractCanonicalYear("2026-01-01")).toBe(2026);
      expect(validateCanonicalDateOnly("2026-02-28")).toBe("2026-02-28");
      expect(validateCanonicalDateOnly("2028-02-29")).toBe("2028-02-29");

      expect(() => validateCanonicalDateOnly("2026-02-29")).toThrow(/inexistante|invalide/i);
      expect(() => validateCanonicalDateOnly("2026/01/01")).toThrow(/invalide/i);
      expect(() => validateCanonicalDateOnly("not-a-date")).toThrow(/invalide/i);
    });

    it("1.2 Enforces startDate <= endDate, consecutive non-overlapping cycles, and overlap detection", () => {
      expect(validatePayrollPeriodRange("2026-08-01", "2026-08-15")).toEqual({
        startDate: "2026-08-01",
        endDate: "2026-08-15"
      });
      expect(validatePayrollPeriodRange("2026-08-01", "2026-08-01")).toEqual({
        startDate: "2026-08-01",
        endDate: "2026-08-01"
      });
      expect(() => validatePayrollPeriodRange("2026-08-16", "2026-08-15")).toThrow(/postérieure/i);

      // Consecutive cycles: NO overlap
      expect(periodsOverlapInclusive("2026-08-01", "2026-08-15", "2026-08-16", "2026-08-31")).toBe(false);
      // Partial & complete overlap
      expect(periodsOverlapInclusive("2026-08-01", "2026-08-15", "2026-08-15", "2026-08-31")).toBe(true);
      expect(periodsOverlapInclusive("2026-08-01", "2026-08-15", "2026-08-05", "2026-08-10")).toBe(true);

      // Cancelled & reversed cycles excluded from overlap
      expect(isCycleActiveForOverlap({ status: "CANCELLED" as any })).toBe(false);
      expect(isCycleActiveForOverlap({ status: "SEALED", isReversed: true })).toBe(false);
      expect(isCycleActiveForOverlap({ status: "DRAFT", reversalOfCycleId: "cyc_orig" } as any)).toBe(false);
      expect(isCycleActiveForOverlap({ status: "SEALED", isReversed: false })).toBe(true);
    });
  });

  describe("2. Lot 02B2-B — Transactional Period Overlap & Concurrency Locks", () => {
    it("2.1 Rejects same-interval and partial-overlap creations (even with different names), isolates tenants & currencies, and releases locks on cancel", async () => {
      const db = createTransactionalLockDb();

      // Cycle 1 acquires 2026-08-01..2026-08-15 for biz_A + HTG
      const res1 = await acquirePayrollPeriodLocksTransactional({
        adminDb: db, businessId: "biz_A", currency: "HTG", cycleId: "cyc_1",
        startDate: "2026-08-01", endDate: "2026-08-15", actorUid: "uid_1"
      });
      expect(res1.lockIds).toHaveLength(15);

      // Same interval, different cycleId/name -> REJECTED
      await expect(
        acquirePayrollPeriodLocksTransactional({
          adminDb: db, businessId: "biz_A", currency: "HTG", cycleId: "cyc_2",
          startDate: "2026-08-01", endDate: "2026-08-15", actorUid: "uid_2"
        })
      ).rejects.toThrow(/Chevauchement de période/i);

      // Partial overlap (Aug 10..Aug 25) -> REJECTED
      await expect(
        acquirePayrollPeriodLocksTransactional({
          adminDb: db, businessId: "biz_A", currency: "HTG", cycleId: "cyc_3",
          startDate: "2026-08-10", endDate: "2026-08-25", actorUid: "uid_2"
        })
      ).rejects.toThrow(/Chevauchement de période/i);

      // Different tenant (biz_B + HTG) -> ALLOWED
      const resBizB = await acquirePayrollPeriodLocksTransactional({
        adminDb: db, businessId: "biz_B", currency: "HTG", cycleId: "cyc_b1",
        startDate: "2026-08-01", endDate: "2026-08-15", actorUid: "uid_b"
      });
      expect(resBizB.lockIds).toHaveLength(15);

      // Different currency (biz_A + USD) -> ALLOWED
      const resUsd = await acquirePayrollPeriodLocksTransactional({
        adminDb: db, businessId: "biz_A", currency: "USD", cycleId: "cyc_usd1",
        startDate: "2026-08-01", endDate: "2026-08-15", actorUid: "uid_1"
      });
      expect(resUsd.lockIds).toHaveLength(15);

      // Release locks on cancellation -> replacement cycle succeeds cleanly!
      const rel = await releasePayrollPeriodLocksTransactional({
        adminDb: db, businessId: "biz_A", currency: "HTG", cycleId: "cyc_1",
        startDate: "2026-08-01", endDate: "2026-08-15", actorUid: "uid_1", reason: "Cycle annulé"
      });
      expect(rel.releasedLockIds).toHaveLength(15);

      const replacement = await acquirePayrollPeriodLocksTransactional({
        adminDb: db, businessId: "biz_A", currency: "HTG", cycleId: "cyc_replacement",
        startDate: "2026-08-01", endDate: "2026-08-15", actorUid: "uid_2"
      });
      expect(replacement.lockIds).toHaveLength(15);
    });
  });

  describe("3. Lot 02B2-C — Tax Rate Normalization, Exclusive effectiveTo & Policy Immutability", () => {
    it("3.1 Accepts strict decimals [0..1] (0, 0.01, 0.05, 1.00) and rejects negative, >1, NaN, Infinity", () => {
      expect(validateDecimalTaxRate(0, "r")).toBe(0);
      expect(validateDecimalTaxRate(0.01, "r")).toBe(0.01);
      expect(validateDecimalTaxRate(0.05, "r")).toBe(0.05);
      expect(validateDecimalTaxRate(1.0, "r")).toBe(1.0);

      for (const bad of [-0.01, 1.01, 6, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => validateDecimalTaxRate(bad, "r")).toThrow(/hors bornes|décimal fini/i);
      }
    });

    it("3.2 Enforces effectiveTo EXCLUSIVE at transition boundary in both isDateInEffectiveRange and resolveTaxRatesForDate", () => {
      expect(isDateInEffectiveRange("2026-05-31", "2026-01-01", "2026-06-01")).toBe(true);
      expect(isDateInEffectiveRange("2026-06-01", "2026-01-01", "2026-06-01")).toBe(false); // Strictly exclusive!

      const cfg: any = {
        enableTaxes: true,
        cnssRateEmployee: 0.06,
        cnssRateEmployer: 0.06,
        cnsRateEmployee: 0.02,
        cnsRateEmployer: 0.03,
        history: [
          { id: "v1", effectiveFrom: "2026-01-01", effectiveTo: "2026-06-01", cnssRateEmployee: 0.04, cnssRateEmployer: 0.04, cnsRateEmployee: 0.01, cnsRateEmployer: 0.02 },
          { id: "v2", effectiveFrom: "2026-06-01", effectiveTo: null, cnssRateEmployee: 0.06, cnssRateEmployer: 0.06, cnsRateEmployee: 0.02, cnsRateEmployer: 0.03 }
        ]
      };
      expect(resolveTaxRatesForDate(cfg, "2026-05-31").cnssRateEmployee).toBe(0.04);
      expect(resolveTaxRatesForDate(cfg, "2026-06-01").cnssRateEmployee).toBe(0.06);
    });

    it("3.3 Blocks policy updates affecting SEALED or PAID cycles, freezes policySnapshot (IRI BLOCKED), and PayrollPoliciesSection uses /api/payroll/tax-policy", () => {
      expect(() =>
        assertPolicyDoesNotAffectClosedCycles("2026-08-10", [{ id: "cyc_s", status: "SEALED", endDate: "2026-08-15" }])
      ).toThrow(/cycle clôturé/i);
      expect(() =>
        assertPolicyDoesNotAffectClosedCycles("2026-08-15", [{ id: "cyc_p", status: "PAID", endDate: "2026-08-15" }])
      ).toThrow(/cycle clôturé/i);
      expect(() =>
        assertPolicyDoesNotAffectClosedCycles("2026-08-16", [{ id: "cyc_p", status: "PAID", endDate: "2026-08-15" }])
      ).not.toThrow();

      const snap = createImmutablePolicySnapshot({
        onaEmployeeRate: 0.06, onaEmployerRate: 0.06, ofatmaEmployeeRate: 0.02, ofatmaEmployerRate: 0.03
      });
      expect(Object.isFrozen(snap)).toBe(true);
      expect(snap.iriStatus).toBe("BLOCKED");
      expect(snap.taxComplete).toBe(false);

      const sectionSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/components/admin/settings/sections/PayrollPoliciesSection.tsx"),
        "utf-8"
      );
      expect(sectionSrc).toContain("saveTaxPolicyViaApi");
      expect(sectionSrc).not.toContain("PayrollPolicyRepository.saveAndActivatePolicy(");
    });
  });

  describe("4. Lot 02B2-D — Unified Authoritative Payroll RBAC Matrix", () => {
    it("4.1 Enforces exact role permissions (PAYROLL_MANAGER/HR_PAYROLL=Makers, MANAGER=no seal, ACCOUNTANT=reverse/no seal, SUPER_ADMIN=no ordinary seal)", () => {
      // Makers without implicit SEAL
      for (const makerRole of ["PAYROLL_MANAGER", "HR_PAYROLL"]) {
        expect(canRolePerformPayrollAction(makerRole, "CREATE_CYCLE")).toBe(true);
        expect(canRolePerformPayrollAction(makerRole, "CALCULATE")).toBe(true);
        expect(canRolePerformPayrollAction(makerRole, "SEAL")).toBe(false);
        expect(canRolePerformPayrollAction(makerRole, "PAY")).toBe(false);
        expect(canRolePerformPayrollAction(makerRole, "REVERSE")).toBe(false);
      }

      // MANAGER: no implicit SEAL/PAY/REVERSE/CONFIG
      expect(canRolePerformPayrollAction("MANAGER", "VIEW")).toBe(true);
      expect(canRolePerformPayrollAction("MANAGER", "EXPORT")).toBe(true);
      for (const denied of ["SEAL", "PAY", "REVERSE", "CONFIG_TAX_POLICY"] as PayrollAction[]) {
        expect(canRolePerformPayrollAction("MANAGER", denied)).toBe(false);
      }

      // ACCOUNTANT: VIEW, EXPORT, REVERSE; no implicit SEAL
      expect(canRolePerformPayrollAction("ACCOUNTANT", "REVERSE")).toBe(true);
      expect(canRolePerformPayrollAction("ACCOUNTANT", "SEAL")).toBe(false);

      // SUPER_ADMIN: no ordinary tenant business approval
      expect(canRolePerformPayrollAction("SUPER_ADMIN", "SEAL")).toBe(false);
      expect(canRolePerformPayrollAction("SUPER_ADMIN", "PAY")).toBe(false);

      // EMPLOYEE & SUPERVISOR: denied tenant-wide payroll
      expect(canRolePerformPayrollAction("EMPLOYEE", "VIEW")).toBe(false);
      expect(canRolePerformPayrollAction("SUPERVISOR", "VIEW")).toBe(false);
    });

    it("4.2 Rejects self-approval, payload role/tenant spoofing, cross-tenant access, and authorizes distinct Checker", () => {
      // Self-approval denied
      expect(() =>
        authorizePayrollAction({
          actor: { uid: "u_owner_1", role: "OWNER", business_id: "biz_1" } as any,
          action: "SEAL",
          targetBusinessId: "biz_1",
          cycleInitiatorIds: ["u_owner_1"]
        })
      ).toThrow(/Séparation des pouvoirs/i);

      // Payload role spoofing denied
      expect(() =>
        authorizePayrollAction({
          actor: { uid: "u_mgr", role: "MANAGER", business_id: "biz_1" } as any,
          action: "SEAL",
          targetBusinessId: "biz_1",
          cycleInitiatorIds: ["u_other"],
          payloadRole: "OWNER"
        })
      ).toThrow(/substitution de rôle/i);

      // Cross-tenant denied
      expect(() =>
        authorizePayrollAction({
          actor: { uid: "u_owner_2", role: "OWNER", business_id: "biz_2" } as any,
          action: "VIEW",
          targetBusinessId: "biz_1"
        })
      ).toThrow(/inter-tenant/i);

      // Distinct Checker (OWNER != maker) authorized
      const ok = authorizePayrollAction({
        actor: { uid: "u_owner_checker", role: "OWNER", business_id: "biz_1" } as any,
        action: "SEAL",
        targetBusinessId: "biz_1",
        cycleInitiatorIds: ["u_hr_maker"]
      });
      expect(ok.authorized).toBe(true);

      // SUPER_ADMIN emergency override ONLY with explicit reason >= 15 chars on REVERSE
      const emergency = authorizePayrollAction({
        actor: { uid: "u_sa", role: "SUPER_ADMIN", business_id: "platform" } as any,
        action: "REVERSE",
        targetBusinessId: "biz_1",
        cycleInitiatorIds: [],
        emergencyOverrideReason: "Incident audit certifié #2026-12"
      });
      expect(emergency.isEmergencyOverride).toBe(true);
    });
  });
});
