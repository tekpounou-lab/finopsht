import React from "react";
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AccrualBasisEngine } from "../../domains/analytics/services/AccrualBasisEngine";
import { AnalyticsEngine, resolveEmployeeContractualHours } from "../../domains/analytics/services/AnalyticsEngine";
import { ExecutiveRecommendationEngine } from "../../domains/analytics/services/ExecutiveRecommendationEngine";
import { ExecutiveAlertEngine } from "../../domains/analytics/services/ExecutiveAlertEngine";
import { ExecutiveScoreEngine } from "../../domains/analytics/services/ExecutiveScoreEngine";
import { ExecutiveFilterProvider } from "../../domains/analytics/context/ExecutiveFilterContext";
import { AnalyticsFilterProvider } from "../../contexts/AnalyticsFilterContext";
import { BIExecutiveKpis } from "../../components/bi/components/BIExecutiveKpis";
import { ExecutiveDepartmentExpenses } from "../../components/executive/ExecutiveDepartmentExpenses";
import { ExecutivePayroll } from "../../components/executive/ExecutivePayroll";
import { ExecutiveStaffLeaderboard } from "../../components/executive/ExecutiveStaffLeaderboard";
import { ExecutiveAIAdvisor } from "../../components/executive/ExecutiveAIAdvisor";
import { ExecutiveAttendance } from "../../components/executive/ExecutiveAttendance";
import { ExecutiveIntelligenceCenter } from "../../components/executive/ExecutiveIntelligenceCenter";
import { ReconciliationBridge } from "../../components/analytics/ReconciliationBridge";
import { WorkforceProfitabilityDashboard } from "../../domains/analytics/components/WorkforceProfitabilityDashboard";
import { WorkforceIntelligenceFramework } from "../../domains/analytics/components/WorkforceIntelligenceFramework";
import { I18nContext } from "../../i18n";
import { AnalyticsSnapshot, KPIComparison } from "../../domains/analytics/types";
import { LedgerTransaction, PayrollRecord, Employee, Branch, Department, PayrollCycle } from "../../types";

const BIZ_ID = "biz_ssot_card_audit";

const makeKpi = <T extends number | null>(currentValue: T, previousValue: T = 0 as T): KPIComparison<T> => ({
  currentValue,
  previousValue,
  difference: (typeof currentValue === "number" && typeof previousValue === "number" ? currentValue - previousValue : null) as T,
  differencePercentage: 0 as T,
  trend: "STABLE",
  direction: "NEUTRAL",
  state: currentValue === null ? "NO_DATA" : currentValue === 0 ? "VALID_ZERO" : "VALID_VALUE",
});

const buildBaseSnapshot = (overrides: Partial<AnalyticsSnapshot> = {}): AnalyticsSnapshot => ({
  period: "CUSTOM",
  customRange: { startDate: "2026-08-01", endDate: "2026-08-31" },
  generatedAt: "2026-08-31T00:00:00.000Z",
  revenue: makeKpi(100000),
  quickbooksSalesRevenue: makeKpi(0),
  expenses: makeKpi(150000),
  operationalExpenses: makeKpi(150000),
  totalExpenses: makeKpi(150000),
  profit: makeKpi(-50000),
  netCashFlow: makeKpi(-40000),
  cashOnHand: makeKpi(35000),
  burnRate: makeKpi(5000),
  payrollCost: makeKpi(120000),
  activeStaff: makeKpi(4),
  attendanceRate: makeKpi(87.5 as number | null),
  attendanceFrequency: makeKpi(90 as number | null),
  latenessRate: makeKpi(5),
  absenceRate: makeKpi(12.5),
  avgHoursWorked: makeKpi(8),
  advanceExposure: makeKpi(2000),
  commissionsPaid: makeKpi(10000),
  payrollAggregates: {
    payrollPaid: 100000,
    commissionsPaid: 10000,
    cnssContributions: 6000,
    cnsContributions: 2000,
    employerChargesSocials: 10000,
    totalEmploymentCost: 120000,
  },
  branchPerformance: [
    {
      branchId: "br_1",
      branchName: "Succursale Nord",
      revenue: 100000,
      expenses: 150000,
      payrollCost: 120000,
      nonPayrollExpenses: 30000,
      profit: -50000,
      margin: -50,
      attendanceRate: 87.5,
      attendanceFrequency: 90,
      employeeCount: 4,
      efficiencyScore: 60,
    },
  ],
  departmentPerformance: [
    {
      departmentId: "dept_ops",
      departmentName: "Opérations",
      expenses: 100000,
      payrollCost: 80000,
      nonPayrollExpenses: 20000,
      employeeCount: 2,
      attendanceRate: 87.5,
      attendanceFrequency: 90,
      averageHours: 8,
      revenue: 70000,
      margin: -43,
    },
    {
      departmentId: "dept_sales",
      departmentName: "Ventes",
      expenses: 50000,
      payrollCost: 40000,
      nonPayrollExpenses: 10000,
      employeeCount: 2,
      attendanceRate: 87.5,
      attendanceFrequency: 90,
      averageHours: 8,
      revenue: 30000,
      margin: -67,
    },
  ],
  employeeScorecards: [
    {
      employeeId: "emp_1",
      employeeName: "Jean Marc",
      branchId: "br_1",
      departmentId: "dept_ops",
      attendanceConsistencyScore: 95,
      latenessScore: 0,
      productivityIndex: 92,
      overtimeHours: 2,
      totalHours: 160,
      baseSalary: 50000,
      commissions: 5000,
      netPaid: 48000,
      payrollCost: 55000,
      underperformanceSignal: false,
      salesVolume: 40000,
    },
  ],
  historicalTrends: [],
  expenseBreakdown: [],
  forecast: { forecast7Days: -85000, forecast15Days: -125000, forecast30Days: -200000 },
  anomalies: [],
  businessHealthScore: 52,
  profitMargin: -50,
  payrollCostRatio: 120,
  isSocialTaxEnabled: true,
  ...overrides,
});

describe("BI & Executive SSOT Card Consistency Audit", () => {
  describe("1. AccrualBasisEngine Dimensional Filtering, Proration & Statutory Taxes", () => {
    const employees: Employee[] = [
      { id: "e1", business_id: BIZ_ID, name: "Alice", branchId: "br_a", departmentId: "dept_sales", status: "ACTIVE", role: "EMPLOYEE", baseSalary: 20000 } as any,
      { id: "e2", business_id: BIZ_ID, name: "Bob", branchId: "br_b", departmentId: "dept_ops", status: "ACTIVE", role: "EMPLOYEE", baseSalary: 30000 } as any,
    ];
    const cycles: PayrollCycle[] = [
      { id: "cyc_aug", business_id: BIZ_ID, startDate: "2026-08-01", endDate: "2026-08-30", status: "COMPLETED" } as any,
    ];
    const payrolls: PayrollRecord[] = [
      {
        id: "pr_e1",
        business_id: BIZ_ID,
        employeeId: "e1",
        cycleId: "cyc_aug",
        // grossSalary already includes commission per payroll engine contract; must NOT double-count commissions
        grossSalary: 25000,
        commissions: 5000,
        cnss_employer_cents: 0,
        ofatma_employer_cents: 0,
        status: "PAID",
      } as any,
      {
        id: "pr_e2",
        business_id: BIZ_ID,
        employeeId: "e2",
        cycleId: "cyc_aug",
        grossSalary: 30000,
        commissions: 0,
        cnss_employer_cents: 180000, // 1,800 HTG
        ofatma_employer_cents: 60000, // 600 HTG
        status: "PAID",
      } as any,
      {
        id: "pr_cancelled",
        business_id: BIZ_ID,
        employeeId: "e1",
        cycleId: "cyc_aug",
        grossSalary: 99999,
        status: "CANCELLED",
      } as any,
    ];
    const txs: LedgerTransaction[] = [
      { id: "tx_inc_a", business_id: BIZ_ID, date: "2026-08-10", type: "INCOME", amount: 80000, employeeId: "e1", cost_center_id: "br_a", status: "POSTED" } as any,
      { id: "tx_exp_a", business_id: BIZ_ID, date: "2026-08-12", type: "EXPENSE", amount: 12000, employeeId: "e1", status: "POSTED" } as any,
      { id: "tx_pen_a", business_id: BIZ_ID, date: "2026-08-13", type: "PENALTY", amount: 2000, employeeId: "e1", status: "POSTED" } as any,
      { id: "tx_inc_untagged", business_id: BIZ_ID, date: "2026-08-14", type: "INCOME", amount: 50000, status: "POSTED" } as any,
      { id: "tx_exp_b", business_id: BIZ_ID, date: "2026-08-15", type: "EXPENSE", amount: 9000, branch_id: "br_b", department_id: "dept_ops", status: "POSTED" } as any,
    ];

    it("enforces branch/employee/transactionType filtering, excludes untagged/cancelled, subtracts penalties, and avoids commission double-counting", async () => {
      const snap = await AccrualBasisEngine.generateSnapshot(
        BIZ_ID,
        {
          startDate: "2026-08-01",
          endDate: "2026-08-30",
          branchId: "br_a",
        },
        txs,
        payrolls,
        employees,
        { businessSettings: { payroll_policies: { enableTaxes: true } }, payrollCycles: cycles }
      );

      // Revenue for br_a via cost_center_id + employee inheritance = 80,000 (excludes br_b & untagged 50,000)
      expect(snap.revenueRecognized).toBe(80000);
      // Expenses for br_a via employee inheritance = 12,000 EXPENSE - 2,000 PENALTY = 10,000
      expect(snap.expensesAccrued).toBe(10000);
      // Payroll for br_a (pr_e1 only; pr_cancelled excluded; commissions not double-counted; explicit 0 employer tax respected -> DEF-9C-08)
      expect(snap.payrollAccrued.total).toBe(25000);
      expect(snap.payrollAccrued.employerContributions).toBe(0);
      expect(snap.byEmployee).toHaveLength(1);
      expect(snap.byEmployee[0].employeeId).toBe("e1");
      expect(snap.byEmployee[0].totalCost).toBe(25000);
    });

    it("prorates payroll costs across sub-period ranges and respects disabled social taxes", async () => {
      const snapHalf = await AccrualBasisEngine.generateSnapshot(
        BIZ_ID,
        {
          startDate: "2026-08-01",
          endDate: "2026-08-15", // 15 / 30 = 0.5
          branchId: "br_b",
        },
        txs,
        payrolls,
        employees,
        { businessSettings: { payroll_policies: { enableTaxes: false } }, payrollCycles: cycles }
      );

      // 30,000 gross * 0.5 = 15,000; taxes disabled -> 0 employerContributions
      expect(snapHalf.payrollAccrued.total).toBe(15000);
      expect(snapHalf.payrollAccrued.employerContributions).toBe(0);
    });

    it("filters accurately by transactionType in AccrualBasisEngine", async () => {
      const snapIncomeOnly = await AccrualBasisEngine.generateSnapshot(
        BIZ_ID,
        { startDate: "2026-08-01", endDate: "2026-08-30", transactionType: "INCOME" },
        txs,
        payrolls,
        employees,
        { payrollCycles: cycles }
      );
      expect(snapIncomeOnly.revenueRecognized).toBe(130000);
      expect(snapIncomeOnly.expensesAccrued).toBe(0);
    });
  });

  describe("2. AnalyticsEngine branchPerformance & departmentPerformance SSOT", () => {
    it("resolves branch cost_center_id and employee branch fallback and subtracts PENALTY in departmentPerformance", () => {
      const branches: Branch[] = [{ id: "br_north", name: "Nord", business_id: BIZ_ID } as any];
      const departments: Department[] = [{ id: "dept_ops", name: "Opérations", business_id: BIZ_ID } as any];
      const employees: Employee[] = [
        { id: "e1", name: "Marc", business_id: BIZ_ID, branchId: "br_north", departmentId: "dept_ops", status: "ACTIVE", role: "EMPLOYEE" } as any,
      ];
      const txs: LedgerTransaction[] = [
        { id: "t1", business_id: BIZ_ID, date: "2026-08-10", type: "INCOME", amount: 50000, cost_center_id: "br_north", departmentId: "dept_ops", status: "POSTED" } as any,
        { id: "t2", business_id: BIZ_ID, date: "2026-08-11", type: "EXPENSE", amount: 10000, employeeId: "e1", departmentId: "dept_ops", status: "POSTED" } as any,
        { id: "t3", business_id: BIZ_ID, date: "2026-08-12", type: "PENALTY", amount: 1500, employeeId: "e1", departmentId: "dept_ops", status: "POSTED" } as any,
      ];

      const snap = AnalyticsEngine.generateSnapshot({
        period: "CUSTOM",
        customRange: { startDate: "2026-08-01", endDate: "2026-08-31" },
        employees,
        transactions: txs,
        branches,
        departments,
        businessId: BIZ_ID,
      });

      const brNorth = snap.branchPerformance.find((b) => b.branchId === "br_north");
      expect(brNorth?.revenue).toBe(50000);
      expect(brNorth?.nonPayrollExpenses).toBe(8500);

      const deptOps = snap.departmentPerformance.find((d) => d.departmentId === "dept_ops");
      expect(deptOps?.nonPayrollExpenses).toBe(8500);
      expect(snap.expenses.currentValue).toBe(8500);
    });
  });

  describe("3. UI Card Consistency & Rendering Audit", () => {
    it("renders BIExecutiveKpis decoupled from isSimplifiedMode, respecting accountingBasis, isSocialTaxEnabled, and N/D forecast fallback", () => {
      const snapshot = buildBaseSnapshot({ forecast: undefined as any });
      const html = renderToStaticMarkup(
        <ExecutiveFilterProvider>
          <AnalyticsFilterProvider>
            <BIExecutiveKpis
              tbi={{
                netMargin: "Marge nette",
                payrollMass: "Masse salariale",
                activeStaff: "Effectif actif",
                attendanceRate: "Assiduité",
              }}
              totalRevenue={100000}
              totalExpenses={150000}
              netProfit={-50000}
              profitMarginPercentage={-50}
              payrollAggregates={snapshot.payrollAggregates}
              isSocialTaxEnabled={false}
              activeEmployeesCount={4}
              attendanceAggregates={{
                attendanceRate: 87.5,
                attendanceFrequency: 90,
                latenessRate: 5,
                absenceRate: 12.5,
                avgHours: 8,
                overrides: 0,
              }}
              totalAdvancesPending={2000}
              biSnapshot={snapshot}
              handleSaveSnapshot={() => {}}
              isSimplifiedMode={true}
              accountingBasis="ACCRUAL"
              accrualSnapshot={{
                period: { startDate: "2026-08-01", endDate: "2026-08-31" },
                revenueRecognized: 111111,
                expensesAccrued: 22222,
                payrollAccrued: {
                  grossSalary: 33333,
                  employerContributions: 0,
                  commissions: 0,
                  bonuses: 0,
                  total: 33333,
                  paid: 0,
                  payable: 33333,
                },
                netIncome: 55556,
                grossMargin: 50,
                operatingMargin: 50,
                workingCapital: {
                  accountsReceivable: 111111,
                  accountsPayable: 22222,
                  cash: 0,
                  total: 88889,
                },
                byDepartment: [],
                byEmployee: [],
                reconciliation: {
                  cashRevenue: 0,
                  accrualRevenue: 111111,
                  varianceRevenue: -111111,
                  cashPayroll: 0,
                  accrualPayroll: 33333,
                  variancePayroll: -33333,
                  cashExpenses: 0,
                  accrualExpenses: 22222,
                  varianceExpenses: -22222,
                },
              }}
            />
          </AnalyticsFilterProvider>
        </ExecutiveFilterProvider>
      );

      // Even though isSimplifiedMode=true, accountingBasis="ACCRUAL" must drive Card 1-4 labels & values
      expect(html).toContain("Comptabilité d&#x27;exercice");
      expect(html).toContain("Factures reçues et passifs");
      expect(html).toContain("33,333");
      // Tax disabled -> subtitle must omit cotisations patronales
      expect(html).toContain("RH : Salaires bruts engagés");
      expect(html).not.toContain("+ cotisations patronales");
      // Forecast null/missing -> N/D instead of 0 HTG
      expect(html).toContain("N/D");
    });

    it("renders ExecutiveDepartmentExpenses with nonPayrollExpenses for Exploitation GL without corrupting Toutes button total", () => {
      const snapshot = buildBaseSnapshot();
      const html = renderToStaticMarkup(
        <ExecutiveDepartmentExpenses snapshot={snapshot} currency="USD" accountingBasis="CASH" />
      );

      expect(html).toContain("Toutes (150,000 USD)");
      expect(html).toContain("Paie décaissée :");
      expect(html).toContain("20,000 USD");
    });

    it("renders ExecutivePayroll without 100% clamp on payrollRatio and separates employer social charges", () => {
      const snapshot = buildBaseSnapshot(); // payroll 120,000 / revenue 100,000 => 120%
      const html = renderToStaticMarkup(
        <ExecutivePayroll snapshot={snapshot} isSocialTaxEnabled={true} currency="HTG" accountingBasis="ACCRUAL" />
      );

      expect(html).toContain("120%");
      expect(html).toContain("Cotisations patronales :");
      expect(html).toContain("10,000 HTG");
    });

    it("renders ExecutiveStaffLeaderboard with resolved branch name and never falls back to unfiltered employees", () => {
      const snapshotWithScorecards = buildBaseSnapshot();
      const htmlWithData = renderToStaticMarkup(
        <ExecutiveStaffLeaderboard
          snapshot={snapshotWithScorecards}
          branches={[{ id: "br_1", name: "Succursale Nord" }]}
          currency="USD"
        />
      );
      expect(htmlWithData).toContain("Succursale Nord");
      expect(htmlWithData).toContain("48,000 USD");
      expect(htmlWithData).not.toContain("Bureau Central");

      const emptySnapshot = buildBaseSnapshot({ employeeScorecards: [] });
      const htmlEmpty = renderToStaticMarkup(
        <ExecutiveStaffLeaderboard
          snapshot={emptySnapshot}
          employees={[{ id: "leak_emp", name: "Should Not Leak", salary: 99999 }]}
          branches={[]}
          currency="HTG"
        />
      );
      expect(htmlEmpty).not.toContain("Should Not Leak");
      expect(htmlEmpty).toContain("Aucun registre de présence ou de paie pour cette sélection.");
    });

    it("renders ExecutiveAIAdvisor & ReconciliationBridge without +- signs on negative numbers and preserves 1-decimal ExecutiveAttendance", () => {
      const snapshot = buildBaseSnapshot(); // profit -50,000, payrollRatio 120%, attendance 87.5%
      const advisorHtml = renderToStaticMarkup(
        <ExecutiveAIAdvisor snapshot={snapshot} currency="USD" accountingBasis="ACCRUAL" />
      );
      expect(advisorHtml).not.toContain("+-");
      expect(advisorHtml).toContain("-50,000 USD");
      expect(advisorHtml).toContain("120%");

      const attHtml = renderToStaticMarkup(<ExecutiveAttendance snapshot={snapshot} />);
      expect(attHtml).toContain("87.5%");

      const bridgeHtml = renderToStaticMarkup(
        <ReconciliationBridge
          currency="USD"
          snapshot={{
            period: { startDate: "2026-08-01", endDate: "2026-08-31" },
            revenueRecognized: 1000,
            expensesAccrued: 500,
            payrollAccrued: {
              grossSalary: 300,
              employerContributions: 0,
              commissions: 0,
              bonuses: 0,
              total: 300,
              paid: 300,
              payable: 0,
            },
            netIncome: 200,
            grossMargin: 50,
            operatingMargin: 20,
            workingCapital: {
              accountsReceivable: 0,
              accountsPayable: 0,
              cash: 1200,
              total: 1200,
            },
            byDepartment: [],
            byEmployee: [],
            reconciliation: {
              cashRevenue: 1200,
              accrualRevenue: 1000,
              varianceRevenue: -200,
              cashPayroll: 450,
              accrualPayroll: 300,
              variancePayroll: -150,
              cashExpenses: 700,
              accrualExpenses: 500,
              varianceExpenses: -200,
            },
          }}
        />
      );
      expect(bridgeHtml).not.toContain("+-");
      expect(bridgeHtml).toContain("-150 USD");
      expect(bridgeHtml).toContain("-200 USD");
    });

    it("supports custom currency parameter in ExecutiveRecommendationEngine, ExecutiveAlertEngine, and ExecutiveScoreEngine", () => {
      const snapshot = buildBaseSnapshot({
        revenue: makeKpi(40000, 100000),
        cashOnHand: makeKpi(15000),
      });
      snapshot.revenue.differencePercentage = -60;

      const recs = ExecutiveRecommendationEngine.generateRecommendations(snapshot, "USD");
      expect(recs.find((r) => r.id === "rec_cash_reserve")?.description).toContain("15,000 USD");

      const alerts = ExecutiveAlertEngine.generateAlerts(snapshot, "USD");
      expect(alerts.find((a) => a.id === "alert_rev_drop")?.description).toContain("40,000 USD");

      const scores = ExecutiveScoreEngine.calculateScorecards(snapshot, "USD");
      expect(scores.find((s) => s.name === "Cash Flow Security")?.explanation).toContain("15,000 USD");
    });

    it("extracts real worked hours from Smart Attendance objects/minutes and matches employee firebase_uid in AnalyticsEngine", () => {
      const emps: Employee[] = [
        {
          id: "emp_qr_1",
          firebase_uid: "uid_qr_1",
          business_id: BIZ_ID,
          name: "Claire Teller",
          status: "ACTIVE",
          role: "EMPLOYEE",
          dailyHours: 8,
          workingDaysPerWeek: 5,
        } as any,
      ];
      const smartLogs: any[] = [
        {
          id: "att_1",
          business_id: BIZ_ID,
          employeeUid: "uid_qr_1",
          status: "COMPLETED",
          checkIn: { timestamp: "2026-08-03T08:00:00.000Z", deviceDate: "2026-08-03" },
          checkOut: { timestamp: "2026-08-03T16:00:00.000Z", deviceDate: "2026-08-03" },
        },
        {
          id: "att_2",
          business_id: BIZ_ID,
          employeeId: "emp_qr_1",
          date: "2026-08-04",
          status: "PRESENT",
          worked_minutes: 420, // 7 hours
        },
        {
          id: "att_3_absent",
          business_id: BIZ_ID,
          employeeId: "emp_qr_1",
          date: "2026-08-05",
          status: "ABSENT",
        },
      ];

      const snap = AnalyticsEngine.generateSnapshot({
        period: "CUSTOM",
        customRange: { startDate: "2026-08-03", endDate: "2026-08-07" }, // 5 working days = 40h expected
        employees: emps,
        transactions: [],
        attendanceLogs: smartLogs,
        payrollRecords: [],
        branches: [],
        departments: [],
        businessId: BIZ_ID,
      });

      // 8h + 7h = 15h / 40h expected = 37.5%; 2 present days / 5 working days = 40%
      expect(snap.attendanceRate.currentValue).toBe(37.5);
      expect(snap.attendanceFrequency.currentValue).toBe(40);
      // Average hours per present shift: (8 + 7) / 2 = 7.5h (not diluted by ABSENT log)
      expect(snap.avgHoursWorked.currentValue).toBe(7.5);
    });

    it("binds ExecutiveIntelligenceCenter top 4 KPI cards to canonical Cash/Accrual SSOT and fixes status & null delta display", () => {
      const baseSnap = buildBaseSnapshot({
        attendanceRate: makeKpi(null as number | null, null as number | null),
        historicalTrends: [
          { key: "2026-08-01", label: "01 Aug", gross: 50000, net: 10000, staff: 4, scans: 4, hours: 32 },
          { key: "2026-08-15", label: "15 Aug", gross: 75000, net: -15000, staff: 4, scans: 4, hours: 30 },
        ],
      });

      const cashHtml = renderToStaticMarkup(
        <ExecutiveFilterProvider>
          <AnalyticsFilterProvider>
            <ExecutiveIntelligenceCenter
              snapshotOverride={baseSnap}
              accountingBasisOverride="CASH"
              cashSnapshot={{
                cashIn: { total: 125000 },
                cashOut: { total: 165000 },
                netCashFlow: -40000,
              }}
            />
          </AnalyticsFilterProvider>
        </ExecutiveFilterProvider>
      );

      expect(cashHtml).toContain("Encaissements (Cash)");
      expect(cashHtml).toContain("125,000");
      expect(cashHtml).toContain("Décaissements Totaux");
      expect(cashHtml).toContain("165,000");
      expect(cashHtml).toContain("Résultat de Trésorerie");
      expect(cashHtml).toContain("-40,000");
      // Outflows > inflows => Critical status on expenses (no longer inverted Healthy)
      expect(cashHtml).toContain("CRITICAL");
      // Null attendance rate must display em-dash instead of misleading 0.0%
      expect(cashHtml).toContain("Taux d&#x27;Assiduité");
      expect(cashHtml).toContain("—");

      const accrualHtml = renderToStaticMarkup(
        <ExecutiveFilterProvider>
          <AnalyticsFilterProvider>
            <ExecutiveIntelligenceCenter
              snapshotOverride={baseSnap}
              accountingBasisOverride="ACCRUAL"
              accrualSnapshot={{
                revenueRecognized: 210000,
                expensesAccrued: 40000,
                payrollAccrued: { total: 60000 },
                netIncome: 110000,
              }}
            />
          </AnalyticsFilterProvider>
        </ExecutiveFilterProvider>
      );

      expect(accrualHtml).toContain("Chiffre d&#x27;Affaires Brut");
      expect(accrualHtml).toContain("210,000");
      expect(accrualHtml).toContain("Dépenses Totales");
      expect(accrualHtml).toContain("100,000");
      expect(accrualHtml).toContain("Bénéfice Net");
      expect(accrualHtml).toContain("110,000");
    });

    it("renders BIExecutiveKpis Card 6 with honest incomplete-config state when contractual schedule is missing", () => {
      const incompleteSnap = buildBaseSnapshot({
        incompleteConfigCount: 3,
        attendanceRate: makeKpi(null as number | null, null as number | null),
        attendanceFrequency: makeKpi(null as number | null, null as number | null),
      });

      const htmlNoHours = renderToStaticMarkup(
        <ExecutiveFilterProvider>
          <AnalyticsFilterProvider>
            <BIExecutiveKpis
              tbi={{
                netMargin: "Marge nette",
                payrollMass: "Masse salariale",
                activeStaff: "Effectif actif",
                attendanceRate: "Taux de Présence",
                avgWorkHours: "Moy. Heures Trav.",
                incompleteConfig: "Config. horaire incomplète",
              }}
              totalRevenue={100000}
              totalExpenses={60000}
              netProfit={40000}
              profitMarginPercentage={40}
              isSocialTaxEnabled={true}
              activeEmployeesCount={3}
              attendanceAggregates={{
                attendanceRate: null,
                attendanceFrequency: null,
                latenessRate: 0,
                absenceRate: 0,
                avgHours: 0,
                overrides: 0,
              }}
              totalAdvancesPending={0}
              biSnapshot={incompleteSnap}
              handleSaveSnapshot={() => {}}
              accountingBasis="CASH"
            />
          </AnalyticsFilterProvider>
        </ExecutiveFilterProvider>
      );

      expect(htmlNoHours).toContain("Config. horaire incomplète");

      const htmlWithRealHours = renderToStaticMarkup(
        <ExecutiveFilterProvider>
          <AnalyticsFilterProvider>
            <BIExecutiveKpis
              tbi={{
                netMargin: "Marge nette",
                payrollMass: "Masse salariale",
                activeStaff: "Effectif actif",
                attendanceRate: "Taux de Présence",
                avgWorkHours: "Moy. Heures Trav.",
                incompleteConfig: "Config. horaire incomplète",
              }}
              totalRevenue={100000}
              totalExpenses={60000}
              netProfit={40000}
              profitMarginPercentage={40}
              isSocialTaxEnabled={true}
              activeEmployeesCount={3}
              attendanceAggregates={{
                attendanceRate: null,
                attendanceFrequency: null,
                latenessRate: 0,
                absenceRate: 0,
                avgHours: 7.5,
                overrides: 1,
              }}
              totalAdvancesPending={0}
              biSnapshot={incompleteSnap}
              handleSaveSnapshot={() => {}}
              accountingBasis="CASH"
            />
          </AnalyticsFilterProvider>
        </ExecutiveFilterProvider>
      );

      expect(htmlWithRealHours).toContain("7.5 hrs");
      expect(htmlWithRealHours).toContain("Config. horaire incomplète");
    });

    it("resolves tenant attendanceRules when employee docs lack dailyHours/weeklyHours and computes real Card 6 attendance KPIs even on unbounded date ranges", () => {
      const finopsEmp: Employee = {
        id: "emp_real_1",
        firebase_uid: "uid_real_1",
        business_id: BIZ_ID,
        name: "Jean Teller",
        status: "ACTIVE",
        role: "EMPLOYEE",
      } as any;

      // Without businessSettings/attendanceRules -> strict Zero-Fallback INCOMPLETE_CONFIG preserved
      const noSettingsRes = resolveEmployeeContractualHours(finopsEmp);
      expect(noSettingsRes.isIncompleteConfig).toBe(true);
      expect(noSettingsRes.dailyHours).toBeNull();
      expect(noSettingsRes.resolutionSource).toBe("INCOMPLETE_CONFIG");

      // With Firestore attendance_rules -> resolves TENANT_ATTENDANCE_RULES
      const tenantSettings = {
        standardHoursPerDay: 8,
        workingDays: [1, 2, 3, 4, 5],
        attendanceRules: {
          standardHoursPerDay: 8,
          workingDays: [1, 2, 3, 4, 5],
        },
      };
      const rulesRes = resolveEmployeeContractualHours(finopsEmp, undefined, tenantSettings);
      expect(rulesRes.isIncompleteConfig).toBe(false);
      expect(rulesRes.dailyHours).toBe(8);
      expect(rulesRes.workingDaysPerWeek).toBe(5);
      expect(rulesRes.resolutionSource).toBe("TENANT_ATTENDANCE_RULES");

      // Mon 2026-08-03 -> Fri 2026-08-07 (5 working days = 40h expected)
      const logs: any[] = [
        {
          id: "log_1",
          business_id: BIZ_ID,
          employeeUid: "uid_real_1",
          date: "2026-08-03",
          checkIn: "08:00",
          checkOut: "16:00",
          realHours: 8,
          status: "NORMAL",
        },
        {
          id: "log_2",
          business_id: BIZ_ID,
          employeeId: "emp_real_1",
          date: "2026-08-04",
          checkIn: "08:00",
          checkOut: "16:00",
          realHours: 8,
          status: "NORMAL",
        },
        {
          id: "log_3",
          business_id: BIZ_ID,
          employeeId: "emp_real_1",
          date: "2026-08-07",
          checkIn: "08:00",
          checkOut: "12:00",
          realHours: 4,
          status: "NORMAL",
        },
      ];

      // 1) Explicit range (5 working days -> 40h expected; 20h worked = 50%; 3/5 days = 60%; avg 20/3 = 6.7h)
      const explicitSnap = AnalyticsEngine.generateSnapshot({
        period: "CUSTOM",
        customRange: { startDate: "2026-08-03", endDate: "2026-08-07" },
        employees: [finopsEmp],
        transactions: [],
        attendanceLogs: logs,
        payrollRecords: [],
        branches: [],
        departments: [],
        businessId: BIZ_ID,
        businessSettings: tenantSettings,
      });

      expect(explicitSnap.incompleteConfigCount).toBe(0);
      expect(explicitSnap.attendanceRate.currentValue).toBe(50);
      expect(explicitSnap.attendanceFrequency.currentValue).toBe(60);
      expect(explicitSnap.avgHoursWorked.currentValue).toBe(6.7);

      // 2) Unbounded range ("Toutes les dates") -> uses effectiveAttendanceRange (2026-08-03..2026-08-07)
      const unboundedSnap = AnalyticsEngine.generateSnapshot({
        period: "CUSTOM",
        customRange: { startDate: "", endDate: "" },
        employees: [finopsEmp],
        transactions: [],
        attendanceLogs: logs,
        payrollRecords: [],
        branches: [],
        departments: [],
        businessId: BIZ_ID,
        businessSettings: tenantSettings,
      });

      expect(unboundedSnap.incompleteConfigCount).toBe(0);
      expect(unboundedSnap.attendanceRate.currentValue).toBe(50);
      expect(unboundedSnap.attendanceFrequency.currentValue).toBe(60);
      expect(unboundedSnap.avgHoursWorked.currentValue).toBe(6.7);
    });

    it("computes accurate real-data columns in WorkforceProfitabilityEngine and renders clean scorecard columns without +- or fake zeros", () => {
      const depts: Department[] = [
        { id: "dept_sales", business_id: BIZ_ID, name: "Ventes Commerciales", branchId: "br_main" } as any,
      ];
      const branches: Branch[] = [
        { id: "br_main", business_id: BIZ_ID, name: "Siège Principal", code: "HQ" } as any,
      ];
      const emps: Employee[] = [
        {
          id: "emp_perf_1",
          firebase_uid: "uid_perf_1",
          business_id: BIZ_ID,
          name: "Marc Commerce",
          role: "CASHIER",
          status: "ACTIVE",
          departmentId: "dept_sales",
          branchId: "br_main",
        } as any,
        {
          id: "emp_perf_2",
          firebase_uid: "uid_perf_2",
          business_id: BIZ_ID,
          name: "Paul Support",
          role: "EMPLOYEE",
          status: "ACTIVE",
          departmentId: "dept_sales",
          branchId: "br_main",
        } as any,
      ];
      const tenantSettings = {
        standardHoursPerDay: 8,
        workingDays: [1, 2, 3, 4, 5],
        socialTaxEnabled: true,
        attendanceRules: {
          standardHoursPerDay: 8,
          workingDays: [1, 2, 3, 4, 5],
        },
      };

      // Marc worked 24h out of 40h expected (Mon-Fri 2026-08-03..07) with Smart Attendance uid + minutes
      // Paul has 0 attendance and 0 cost (should show N/D for ROI, Attendance? No, attendance has expectedHours=40 -> 0%, 0h; Rev/Heure -> N/D)
      const logs: any[] = [
        {
          id: "att_m1",
          business_id: BIZ_ID,
          employeeUid: "uid_perf_1",
          date: "2026-08-03",
          status: "COMPLETED",
          worked_minutes: 480, // 8h
        },
        {
          id: "att_m2",
          business_id: BIZ_ID,
          employeeUid: "uid_perf_1",
          date: "2026-08-04",
          status: "LATE",
          checkIn: { timestamp: "2026-08-04T09:00:00.000Z" },
          checkOut: { timestamp: "2026-08-04T17:00:00.000Z" }, // 8h
        },
        {
          id: "att_m3",
          business_id: BIZ_ID,
          employeeId: "emp_perf_1",
          date: "2026-08-05",
          status: "PRESENT",
          realHours: 8, // 8h -> total 24h / 40h = 60%
        },
      ];

      // Cash-disbursed payroll for Marc: 20,000 HTG gross + 2,000 employer contributions = 22,000 HTG
      // Unpaid/void payroll for Paul should be excluded in CASH mode
      const payrolls: any[] = [
        {
          id: "pay_m1",
          business_id: BIZ_ID,
          employeeId: "emp_perf_1",
          status: "PAID",
          paidAt: "2026-08-06",
          period_start: "2026-08-03",
          period_end: "2026-08-07",
          gross_salary_cents: 2000000,
          employer_contributions_cents: 200000,
          currency: "HTG",
        },
        {
          id: "pay_p_void",
          business_id: BIZ_ID,
          employeeId: "emp_perf_2",
          status: "CANCELLED",
          paidAt: "2026-08-06",
          gross_salary_cents: 1500000,
          currency: "HTG",
        },
      ];

      // Marc generated 11,000 HTG revenue (negative margin -11,000 HTG, ROI -50%)
      const txs: any[] = [
        {
          id: "tx_m1",
          business_id: BIZ_ID,
          employeeUid: "uid_perf_1",
          type: "INCOME",
          status: "POSTED",
          date: "2026-08-04",
          amount: 11000,
          currency: "HTG",
        },
        {
          id: "tx_m_void",
          business_id: BIZ_ID,
          employeeUid: "uid_perf_1",
          type: "INCOME",
          status: "VOID",
          date: "2026-08-04",
          amount: 99000,
          currency: "HTG",
        },
      ];

      const snap = AnalyticsEngine.generateSnapshot({
        period: "CUSTOM",
        customRange: { startDate: "2026-08-03", endDate: "2026-08-07" },
        employees: emps,
        transactions: txs,
        attendanceLogs: logs,
        payrollRecords: payrolls,
        branches,
        departments: depts,
        businessId: BIZ_ID,
        businessSettings: tenantSettings,
        accountingMode: "CASH",
      });

      const marc = snap.workforceProfitability?.employees.find((e) => e.employeeId === "emp_perf_1");
      const paul = snap.workforceProfitability?.employees.find((e) => e.employeeId === "emp_perf_2");
      expect(marc).toBeDefined();
      expect(paul).toBeDefined();
      expect(marc!.attendance.workedHours).toBe(24);
      expect(marc!.attendance.expectedHours).toBe(40);
      expect(marc!.attendance.attendanceRate).toBe(60);
      expect(marc!.financial.totalEmploymentCost).toBe(22000);
      expect(marc!.profitability.employeeRevenue).toBe(11000);
      expect(marc!.profitability.employeeGrossMargin).toBe(-11000);
      expect(marc!.profitability.roi).toBe(-50);
      // 11,000 / 24h = 458 HTG/h
      expect(marc!.efficiency.revenuePerHour).toBe(458);

      // Paul had CANCELLED payroll & 0 hours
      expect(paul!.financial.totalEmploymentCost).toBe(0);
      expect(paul!.attendance.workedHours).toBe(0);

      // Render dashboard table with HTG snapshot and verify clean formatting (no "+-", N/D for zero-cost/zero-hour)
      const htgHtml = renderToStaticMarkup(
        <ExecutiveFilterProvider>
          <WorkforceProfitabilityDashboard
            initialTab="employee"
            snapshotOverride={snap}
            usdToHtgRate={130}
          />
        </ExecutiveFilterProvider>
      );

      expect(htgHtml).not.toContain("+-");
      expect(htgHtml).toContain("Marc Commerce");
      expect(htgHtml).toContain("Ventes Commerciales");
      expect(htgHtml).toContain("22,000");
      expect(htgHtml).toContain("11,000");
      expect(htgHtml).toContain("-11,000");
      expect(htgHtml).toContain("-50%");
      expect(htgHtml).toContain("60%");
      expect(htgHtml).toContain("24h • 1 R / 0 A");
      expect(htgHtml).toContain("458/h");
      expect(htgHtml).toContain("N/D");

      // Render WorkforceIntelligenceFramework Leaderboard (analytics sub-tab) and verify real SSOT columns
      const frameworkHtml = renderToStaticMarkup(
        <I18nContext.Provider value={{ language: "fr", setLanguage: () => {}, t: {} as any }}>
          <ExecutiveFilterProvider>
            <WorkforceIntelligenceFramework
              initialSubTab="analytics"
              snapshotOverride={snap}
              usdToHtgRate={130}
            />
          </ExecutiveFilterProvider>
        </I18nContext.Provider>
      );

      expect(frameworkHtml).toContain("Classement Automatique des Collaborateurs");
      expect(frameworkHtml).toContain("2026-08-03 → 2026-08-07");
      expect(frameworkHtml).toContain("Marc Commerce");
      expect(frameworkHtml).toContain("CASHIER");
      expect(frameworkHtml).toContain("Ventes Commerciales");
      expect(frameworkHtml).toContain("24h");
      expect(frameworkHtml).toContain("60% / 40h");
      expect(frameworkHtml).toContain("22,000 HTG");
      expect(frameworkHtml).toContain("Brut 20,000 HTG + Chg 2,000 HTG");
      expect(frameworkHtml).toContain("/ 100");
    });
  });
});

