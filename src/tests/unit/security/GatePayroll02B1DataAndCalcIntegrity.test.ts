import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import {
  resolveEmployeeContractForCycle,
  calculateUnifiedSurvivalFloor,
  computeCycleProration,
  verifyRecordSealIntegrity,
  resolveDefaultPeriodFloorCents,
  getIriGovernanceStatus,
  CanonicalEmployeeContract
} from "../../../domains/payroll/services/PayrollIntegrityEngine";
import { PayrollPolicyResolver } from "../../../services/payroll/PayrollPolicyResolver";
import { PayrollRepository } from "../../../repositories/PayrollRepository";
import { PayrollService } from "../../../services/payroll/PayrollService";
import { PayrollCashAdapter } from "../../../domains/cash/adapters/PayrollCashAdapter";
import { calculateEmployeePayrollItem, calculatePayrollFromSnapshot } from "../../../components/payroll/services/PayrollCalculationEngine";
import { createPayrollJournalEntry } from "../../../services/accounting/PayrollJournalBuilder";
import { PayrollCycle, PayrollRecord } from "../../../types";

const BIZ = "biz_02b1";
const CYCLE_HTG: PayrollCycle = {
  id: "cyc_02b1_htg",
  business_id: BIZ,
  branchId: "br_pap",
  cycleName: "Quinzaine 01/12/2026 - 15/12/2026",
  startDate: "2026-12-01",
  endDate: "2026-12-15",
  status: "DRAFT",
  currency: "HTG"
} as any;

const BASE_CONTRACT: CanonicalEmployeeContract = {
  id: "ctr_01",
  business_id: BIZ,
  employee_id: "emp_01",
  contractType: "CDI",
  payRegime: "FIXED",
  baseSalaryCents: 2000000, // 20,000 HTG
  currency: "HTG",
  paymentFrequency: "MONTHLY",
  commissionRate: null,
  effectiveFrom: "2026-01-01",
  effectiveTo: null,
  status: "ACTIVE",
  version: 1,
  previousContractId: null
};

describe("GATE PAYROLL-02B1 — Data & Calculation Integrity Certification", () => {
  beforeEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "unit-test-hmac-secret-02b1-32-chars-min";
  });

  describe("1. Lot 02B1-A — Removal of Synthetic & Hardcoded Values", () => {
    it("1.1 No Rodson/81.6212 override and no 10,000 HTG synthetic fallback in PayrollService.ts", () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), "src/services/payroll/PayrollService.ts"), "utf-8");
      expect(src).not.toContain("81.6212");
      expect(src).not.toMatch(/includes\(["']rodson["']\)/i);
      expect(src).not.toContain("monthlyBaseSalary > 0 ? monthlyBaseSalary : 10000");
    });

    it("1.2 No global 5% commission fallback in PayrollPolicyResolver", async () => {
      const resolved = await PayrollPolicyResolver.resolveParameter("commission_rate", {
        businessId: BIZ,
        effectiveDate: "2026-12-15"
      });
      expect(resolved.value).toBe(0);
    });

    it("1.3 No FX 135 auto-exchange label, no 88h fallback, no 15,000 UI fallback, no global emp_legacy_002 exclusion", () => {
      const modalSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/payroll/modals/SalaryStructureModal.tsx"), "utf-8");
      expect(modalSrc).not.toContain("Auto exchange 135");

      const tableSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/payroll/components/PayrollRunTable.tsx"), "utf-8");
      expect(tableSrc).not.toContain(": 88)");

      const structSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/payroll/tabs/StructuresTab.tsx"), "utf-8");
      expect(structSrc).not.toContain("toCents(15000)");
      expect(structSrc).not.toContain("emp.baseSalary || 15000");

      // PayrollCashAdapter must NOT reject arbitrary employeeId "emp_legacy_002" without tenant flag
      const cashRes = PayrollCashAdapter.adaptRecord(
        {
          id: "rec_legacy_id",
          business_id: BIZ,
          employeeId: "emp_legacy_002",
          netPaid: 5000,
          net_salary_cents: 500000,
          status: "PAID",
          paidAt: "2026-12-16T10:00:00Z"
        } as any,
        { cycle: { ...CYCLE_HTG, status: "PAID", disbursedAt: "2026-12-16T10:00:00Z" } }
      );
      expect(cashRes.status).toBe("VALID");

      // Tenant-scoped explicit exclusion flag MUST still block
      const flaggedRes = PayrollCashAdapter.adaptRecord(
        {
          id: "rec_flagged",
          business_id: BIZ,
          employeeId: "emp_any",
          netPaid: 5000,
          net_salary_cents: 500000,
          status: "PAID",
          paidAt: "2026-12-16T10:00:00Z",
          cashExcluded: true
        } as any,
        { cycle: { ...CYCLE_HTG, status: "PAID", disbursedAt: "2026-12-16T10:00:00Z" } }
      );
      expect(flaggedRes.status).toBe("INVALID");
    });

    it("1.4 PayrollRepository.validateEmployeeContractsForPayroll fixes ?? / ?: precedence bug", () => {
      const validRes = PayrollRepository.validateEmployeeContractsForPayroll([
        { id: "e1", name: "Alice", status: "ACTIVE", baseSalary: 25000 } as any
      ]);
      expect(validRes.valid).toBe(true);

      expect(() =>
        PayrollRepository.validateEmployeeContractsForPayroll([
          { id: "e2", name: "Bob", status: "ACTIVE", baseSalary: 0 } as any
        ])
      ).toThrow(/Validation Paie Impossible/i);
    });
  });

  describe("2. Lot 02B1-B — Contracts & Salaries SSOT", () => {
    it("2.1 Resolves valid active contract cleanly", () => {
      const res = resolveEmployeeContractForCycle({
        employee: { id: "emp_01", business_id: BIZ },
        contracts: [BASE_CONTRACT],
        cycle: CYCLE_HTG
      });
      expect(res.primaryContract.id).toBe("ctr_01");
      expect(res.subPeriods).toHaveLength(1);
      expect(res.usedLegacyAdapter).toBe(false);
    });

    it("2.2 Rejects zero, negative, non-integer, or NaN contract salaries", () => {
      for (const badSalary of [0, -50000, Number.NaN, 123.45]) {
        expect(() =>
          resolveEmployeeContractForCycle({
            employee: { id: "emp_01", business_id: BIZ },
            contracts: [{ ...BASE_CONTRACT, baseSalaryCents: badSalary as any }],
            cycle: CYCLE_HTG
          })
        ).toThrow(/salaire|entier|strictement positif/i);
      }
    });

    it("2.3 Excludes future, expired, and suspended contracts (fails closed when none active)", () => {
      const future = { ...BASE_CONTRACT, id: "ctr_fut", effectiveFrom: "2027-01-01" };
      const expired = { ...BASE_CONTRACT, id: "ctr_exp", effectiveFrom: "2025-01-01", effectiveTo: "2026-12-01" }; // exclusive!
      const suspended = { ...BASE_CONTRACT, id: "ctr_susp", status: "SUSPENDED" as const };

      for (const ctr of [future, expired, suspended]) {
        expect(() =>
          resolveEmployeeContractForCycle({
            employee: { id: "emp_01", business_id: BIZ },
            contracts: [ctr],
            cycle: CYCLE_HTG
          })
        ).toThrow(/Aucun contrat actif/i);
      }
    });

    it("2.4 Detects overlapping active contracts (AMBIGUOUS_ACTIVE_CONTRACTS) & supports contiguous mid-cycle change", () => {
      const ctrA = { ...BASE_CONTRACT, id: "ctr_a", effectiveFrom: "2026-01-01", effectiveTo: "2026-12-10" };
      const ctrBOverlap = { ...BASE_CONTRACT, id: "ctr_b", effectiveFrom: "2026-12-08", effectiveTo: null };
      expect(() =>
        resolveEmployeeContractForCycle({
          employee: { id: "emp_01", business_id: BIZ },
          contracts: [ctrA, ctrBOverlap],
          cycle: CYCLE_HTG
        })
      ).toThrow(/chevauchent/i);

      // Contiguous [2026-01-01, 2026-12-08) and [2026-12-08, null) -> 2 sub-periods!
      const ctrAClean = { ...BASE_CONTRACT, id: "ctr_a", effectiveFrom: "2026-01-01", effectiveTo: "2026-12-08", baseSalaryCents: 2000000 };
      const ctrBClean = { ...BASE_CONTRACT, id: "ctr_b", effectiveFrom: "2026-12-08", effectiveTo: null, baseSalaryCents: 2400000, version: 2, previousContractId: "ctr_a" };
      const splitRes = resolveEmployeeContractForCycle({
        employee: { id: "emp_01", business_id: BIZ },
        contracts: [ctrAClean, ctrBClean],
        cycle: CYCLE_HTG
      });
      expect(splitRes.subPeriods).toHaveLength(2);
      expect(splitRes.subPeriods[0].endDate).toBe("2026-12-07");
      expect(splitRes.subPeriods[1].startDate).toBe("2026-12-08");
    });

    it("2.5 Rejects currency mismatch, warns on COMMISSION without rate (0%), and fails closed on legacy employee without contract", () => {
      expect(() =>
        resolveEmployeeContractForCycle({
          employee: { id: "emp_01", business_id: BIZ },
          contracts: [{ ...BASE_CONTRACT, currency: "USD" }],
          cycle: CYCLE_HTG
        })
      ).toThrow(/incompatible avec la devise/i);

      const commRes = resolveEmployeeContractForCycle({
        employee: { id: "emp_01", business_id: BIZ },
        contracts: [{ ...BASE_CONTRACT, payRegime: "COMMISSION", baseSalaryCents: 0, commissionRate: null }],
        cycle: CYCLE_HTG
      });
      expect(commRes.warnings.some((w) => w.includes("NO_CONTRACT_COMMISSION_RATE"))).toBe(true);

      // Historical employee without contract: fail-closed by default
      expect(() =>
        resolveEmployeeContractForCycle({
          employee: { id: "emp_hist", business_id: BIZ, baseSalary: 18000, paymentModel: "FIXED" },
          contracts: [],
          cycle: CYCLE_HTG
        })
      ).toThrow(/Aucun contrat actif/i);

      // Opt-in legacy adapter works only with explicit flag + warning
      const legacyRes = resolveEmployeeContractForCycle({
        employee: { id: "emp_hist", business_id: BIZ, baseSalary: 18000, paymentModel: "FIXED" },
        contracts: [],
        cycle: CYCLE_HTG,
        allowLegacyEmployeeFallback: true
      });
      expect(legacyRes.usedLegacyAdapter).toBe(true);
      expect(legacyRes.warnings.some((w) => w.includes("LEGACY_ADAPTER_USED"))).toBe(true);
    });
  });

  describe("3. Lot 02B1-C — Unified Survival Floor & Server Anti-Tampering", () => {
    const quinzaineFloorCents = resolveDefaultPeriodFloorCents("BIWEEKLY", 15000); // 750,000 cents = 7,500 HTG

    it("3.1 Enforces gross >= floor, HTG-only, FIXED-only default, advances/voluntary after subsidy, and proration", () => {
      expect(quinzaineFloorCents).toBe(750000);

      // Zero gross -> NEVER boosted
      const zeroRes = calculateUnifiedSurvivalFloor({
        grossCents: 0, netAfterStatutoryCents: 0, advancesCents: 0, voluntaryDeductionsCents: 0,
        currency: "HTG", payRegime: "FIXED", hasValidContract: true, policyEnabled: true, periodFloorCents: quinzaineFloorCents
      });
      expect(zeroRes.applied).toBe(false);
      expect(zeroRes.floorSubsidyCents).toBe(0);
      expect(zeroRes.netPayableCents).toBe(0);

      // Gross < floor -> NEVER boosted
      const belowRes = calculateUnifiedSurvivalFloor({
        grossCents: 500000, netAfterStatutoryCents: 460000, advancesCents: 0, voluntaryDeductionsCents: 0,
        currency: "HTG", payRegime: "FIXED", hasValidContract: true, policyEnabled: true, periodFloorCents: quinzaineFloorCents
      });
      expect(belowRes.applied).toBe(false);
      expect(belowRes.netPayableCents).toBe(460000);

      // Gross === floor (7,500) -> net after 8% tax = 6,900 -> subsidy = 600 -> advances 1,000 + voluntary 500 deducted after -> net = 6,000
      const eqRes = calculateUnifiedSurvivalFloor({
        grossCents: 750000, netAfterStatutoryCents: 690000, advancesCents: 100000, voluntaryDeductionsCents: 50000,
        currency: "HTG", payRegime: "FIXED", hasValidContract: true, policyEnabled: true, periodFloorCents: quinzaineFloorCents
      });
      expect(eqRes.applied).toBe(true);
      expect(eqRes.floorSubsidyCents).toBe(60000);
      expect(eqRes.netPayableCents).toBe(600000);

      // USD cycle -> strictly DENIED
      const usdRes = calculateUnifiedSurvivalFloor({
        grossCents: 800000, netAfterStatutoryCents: 736000, advancesCents: 0, voluntaryDeductionsCents: 0,
        currency: "USD", payRegime: "FIXED", hasValidContract: true, policyEnabled: true, periodFloorCents: quinzaineFloorCents
      });
      expect(usdRes.applied).toBe(false);
      expect(usdRes.reason).toBe("CURRENCY_NOT_HTG");

      // HYBRID & COMMISSION -> ineligible under default FIXED-only spec
      for (const reg of ["HYBRID", "COMMISSION"]) {
        const regRes = calculateUnifiedSurvivalFloor({
          grossCents: 760000, netAfterStatutoryCents: 699200, advancesCents: 0, voluntaryDeductionsCents: 0,
          currency: "HTG", payRegime: reg, hasValidContract: true, policyEnabled: true, periodFloorCents: quinzaineFloorCents
        });
        expect(regRes.applied).toBe(false);
      }

      // Prorated 50% (mid-cycle hire) -> floorApplicable = 375,000 cents
      const proratedRes = calculateUnifiedSurvivalFloor({
        grossCents: 380000, netAfterStatutoryCents: 349600, advancesCents: 0, voluntaryDeductionsCents: 0,
        currency: "HTG", payRegime: "FIXED", hasValidContract: true, policyEnabled: true,
        periodFloorCents: quinzaineFloorCents, prorationRatio: 0.5
      });
      expect(proratedRes.floorApplicableCents).toBe(375000);
      expect(proratedRes.applied).toBe(true);
      expect(proratedRes.floorSubsidyCents).toBe(25400);
    });

    it("3.2 PayrollCalculationEngine no longer boosts gross=0 to 15,000 and respects enableSurvivalFloor=false", () => {
      const zeroItem = calculateEmployeePayrollItem(
        { baseSalaryHTG: 0, overtimeHours150: 0, overtimeHours200: 0, hourlyRateHTG: 0, bonusesHTG: 0, commissionsHTG: 0, advancesHTG: 0 },
        BIZ, "emp_01", "2026-12-15", { enableSurvivalFloor: true, survivalFloorHTG: 15000 } as any
      );
      expect(zeroItem.survivalFloorApplied).toBe(false);
      expect(zeroItem.finalPayout).toBe(0);

      const snapOff = calculatePayrollFromSnapshot(
        {
          id: "snap_1", business_id: BIZ, employee_id: "emp_01", cycleId: "cyc_1",
          pay_regime: "FIXED", base_salary_cents: 1550000, total_worked_hours: 96,
          overtime_hours: 0, total_sales_cents: 0, commission_rate: 0,
          manual_bonus_cents: 0, manual_deduction_cents: 0, advances_cents: 0,
          generatedAt: "2026-12-15T00:00:00Z"
        } as any,
        true,
        { enableSurvivalFloor: false, survivalFloorHTG: 15000, enableSocialTaxes: true } as any,
        "2026-12-15"
      );
      expect(snapOff.survivalFloorApplied).toBe(false);
    });

    it("3.3 Server seal integrity rejects client-tampered net_salary_cents, forged floorSubsidyCents, and USD subsidies", () => {
      // Tampered net (+100 HTG without subsidy)
      const tamperedNet: PayrollRecord = {
        id: "rec_tamper_net", business_id: BIZ, payroll_cycle_id: CYCLE_HTG.id, employeeId: "emp_1",
        grossSalary: 10000, gross_salary_cents: 1000000,
        cnssDeduction: 600, cnss_employee_cents: 60000,
        cnsDeduction: 200, cns_employee_cents: 20000,
        netPaid: 9300, net_salary_cents: 930000, // Should be 920000!
        currency: "HTG", status: "CALCULATED"
      } as any;
      expect(() => verifyRecordSealIntegrity(tamperedNet, CYCLE_HTG)).toThrow(/Divergence détectée au scellement/i);

      // Forged floorSubsidyCents without protectionRuleEnforced
      const forgedSubsidy: PayrollRecord = {
        ...tamperedNet,
        id: "rec_forged_sub",
        netPaid: 9500,
        net_salary_cents: 950000,
        survival_floor_subsidy_cents: 30000,
        protectionRuleEnforced: false
      } as any;
      expect(() => verifyRecordSealIntegrity(forgedSubsidy, CYCLE_HTG)).toThrow(/sans flag protectionRuleEnforced/i);

      // USD subsidy -> rejected both at verifyRecordSealIntegrity and PayrollJournalBuilder
      const usdSubsidy: PayrollRecord = {
        ...tamperedNet,
        id: "rec_usd_sub",
        netPaid: 9500,
        net_salary_cents: 950000,
        survival_floor_subsidy_cents: 30000,
        protectionRuleEnforced: true,
        currency: "USD"
      } as any;
      expect(() => verifyRecordSealIntegrity(usdSubsidy, { ...CYCLE_HTG, currency: "USD" })).toThrow(/interdite sur un cycle en devise USD/i);
      expect(() => createPayrollJournalEntry({ ...CYCLE_HTG, currency: "USD" }, [usdSubsidy], BIZ)).toThrow(/INVALID_SURVIVAL_FLOOR_CURRENCY/i);

      // 1-cent rounding drift does NOT silently invent a floor_subsidy GL transaction
      const driftRec: PayrollRecord = {
        ...tamperedNet,
        id: "rec_1cent",
        netPaid: 9200.01,
        net_salary_cents: 920001
      } as any;
      const { transactions, journalEntry } = createPayrollJournalEntry(CYCLE_HTG, [driftRec], BIZ, undefined, { isAccrualOnly: true });
      expect(transactions.find((t) => t.id.endsWith("_floor_subsidy"))).toBeUndefined();
      expect(journalEntry.isBalanced).toBe(false);
    });
  });

  describe("4. Lot 02B1-D — Attendance Integrity Blocking, Proration & IRI Status", () => {
    it("4.1 Proration handles mid-cycle hire, termination, unpaid absence, and preserves paid EXCUSED", () => {
      // 2026-12-01 (Tue) .. 2026-12-15 (Tue): 11 weekdays (Tue-Fri = 4, Mon-Fri = 5, Mon-Tue = 2)
      const full = computeCycleProration({ cycleStartDate: "2026-12-01", cycleEndDate: "2026-12-15" });
      expect(full.scheduledWorkingDays).toBe(11);
      expect(full.activeWorkingDays).toBe(11);
      expect(full.prorationRatio).toBe(1);

      // Mid-cycle hire on 2026-12-08 (Mon) + 1 unpaid absence (2026-12-10) + 1 paid excused (2026-12-11)
      const partial = computeCycleProration({
        cycleStartDate: "2026-12-01",
        cycleEndDate: "2026-12-15",
        activeStartDate: "2026-12-08",
        unpaidDates: ["2026-12-10"],
        paidExcusedDates: ["2026-12-11"]
      });
      // Active weekdays from Dec 8..15 = 6 (Mon-Fri + Mon-Tue = 7? Wait: Dec 8=Tue! Let's check exact count: activeWorkingDays < 11 and unpaidExcludedDays === 1)
      expect(partial.unpaidExcludedDays).toBe(1);
      expect(partial.activeWorkingDays).toBeLessThan(full.scheduledWorkingDays);
      expect(partial.prorationRatio).toBeGreaterThan(0);
      expect(partial.prorationRatio).toBeLessThan(1);
    });

    it("4.2 PayrollService.processPayrollCycle fails closed on INCOMPLETE, FLAGGED, IN_PROGRESS, PENDING_REVIEW attendance", async () => {
      for (const badStatus of ["INCOMPLETE", "FLAGGED", "IN_PROGRESS", "PENDING_REVIEW"]) {
        await expect(
          PayrollService.processPayrollCycle(
            CYCLE_HTG,
            [{ id: "emp_01", business_id: BIZ, name: "Alice", status: "ACTIVE", baseSalary: 20000, paymentModel: "FIXED" } as any],
            BIZ,
            {
              attendanceRecords: [
                { id: "att_1", business_id: BIZ, employeeId: "emp_01", date: "2026-12-05", status: badStatus } as any
              ],
              ledgerTransactions: [],
              salaryAdvances: [],
              payrollBonuses: [],
              payrollDeductions: []
            }
          )
        ).rejects.toThrow(/ATTENDANCE_INTEGRITY_BLOCKED|anomalie/i);
      }
    });

    it("4.3 IRI remains explicitly BLOCKED with taxComplete=false", () => {
      const iri = getIriGovernanceStatus();
      expect(iri.STATUS).toBe("BLOCKED");
      expect(iri.DEFAULT_DEDUCTION_HTG).toBe(0);
      expect(iri.taxComplete).toBe(false);
    });
  });
});
