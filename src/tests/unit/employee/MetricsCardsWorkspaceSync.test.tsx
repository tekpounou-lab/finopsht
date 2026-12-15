import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

vi.mock("../../../lib/firebase", () => ({
  auth: { currentUser: null },
  db: {},
}));

vi.mock("../../../modules/identity/IdentityContext", () => ({
  useIdentity: () => ({ identity: null }),
}));

vi.mock("../../../contexts/BusinessContext", () => ({
  useOptionalBusinessContext: () => null,
}));

vi.mock("../../../repositories/BadgeRepository", () => ({
  BadgeRepository: {
    getBadgeByEmployee: vi.fn().mockResolvedValue(null),
  },
}));

import { MetricsCards } from "../../../pages/employee/components/MetricsCards";
import { MyWorkspace } from "../../../pages/employee/MyWorkspace";
import { AnalyticsEngine } from "../../../domains/analytics/services/AnalyticsEngine";
import {
  AttendanceRecord,
  Employee,
  EmployeeContract,
  LedgerTransaction,
  PayrollRecord,
} from "../../../types";

const BIZ_ID = "biz_metrics_sync_test";

const makeEmployee = (overrides: Partial<Employee> = {}): Employee => ({
  id: "emp_sync_1",
  name: "Jean Marc",
  email: "jean.marc@finops.erp",
  role: "EMPLOYEE",
  position: "Vendeur",
  departmentId: "dept_sales",
  branchId: "branch_1",
  hireDate: "2025-01-10",
  status: "ACTIVE",
  isActive: true,
  baseSalary: 25000,
  paymentModel: "FIXED",
  contractType: "cdi",
  business_id: BIZ_ID,
  createdAt: "2025-01-10T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
  ...overrides,
});

const extractText = (html: string): string =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\u00a0|\u202f/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("MetricsCards & MyWorkspace Card 1 (PRÉSENCE) / Card 2 (COMPENSATION) synchronization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("Card 1 & Card 2 direct component rendering (MetricsCards)", () => {
    it("removes hardcoded July 2026 fallback strings and formats zero commissions with resolved currency", () => {
      const emp = makeEmployee({ baseSalary: 30000, paymentModel: "COMMISSION" });
      const html = renderToStaticMarkup(
        <MetricsCards employee={emp} tw={{ kpiPresenceTitle: "PRÉSENCE" }} />
      );
      const text = extractText(html);

      expect(text).not.toContain("JUILLET 2026");
      expect(text).not.toContain("31 Juillet 2026");
      expect(text).toContain("N/D");
      expect(text).toContain("0.0h");
      expect(text).toContain("0.0%");
      expect(text).toContain("COMMISSION");
      expect(text).toContain("30");
    });

    it("updates Card 2 immediately when an active EmployeeContract has newer salary, payRegime, contractType, and currency", () => {
      const emp = makeEmployee({
        baseSalary: 20000,
        paymentModel: "FIXED",
        contractType: "cdi",
        updatedAt: "2026-06-01T10:00:00.000Z",
      });
      const updatedContract: EmployeeContract & { updatedAt?: string; currency?: string } = {
        id: "con_new",
        employeeId: emp.id,
        business_id: BIZ_ID,
        fileUrl: "https://example.com/con.pdf",
        contractType: "cdd",
        payRegime: "hybrid",
        salaryBaseHtg: 45000,
        commissionRate: 0.1,
        generatedAt: "2026-06-10T10:00:00.000Z",
        updatedAt: "2026-06-15T10:00:00.000Z",
        status: "active",
      };

      const html = renderToStaticMarkup(
        <MetricsCards
          employee={emp}
          contract={updatedContract}
          scorecard={{
            attendanceConsistencyScore: 92,
            latenessScore: 5,
            totalHours: 148,
            commissions: 4250,
            currentMonthLabel: "AOÛT 2026",
            currentDayLabel: "18 août 2026",
          }}
          tw={{ kpiPresenceTitle: "PRÉSENCE" }}
        />
      );
      const text = extractText(html);

      // Card 1 updated values
      expect(text).toContain("92.0%");
      expect(text).toContain("148.0h");
      expect(text).toContain("5.0%");
      expect(text).toContain("AOÛT 2026");
      expect(text).toContain("18 août 2026");

      // Card 2 updated contract values
      expect(text).toContain("HYBRID");
      expect(text).toContain("CDD");
      expect(text).toContain("45");
      expect(text).toContain("4 250");
    });

    it("prefers newer employee updates over an older contract and ignores terminated contracts", () => {
      const emp = makeEmployee({
        baseSalary: 52000,
        paymentModel: "HYBRID",
        contractType: "cdi",
        updatedAt: "2026-07-20T12:00:00.000Z",
      });
      const terminatedContract: EmployeeContract = {
        id: "con_term",
        employeeId: emp.id,
        business_id: BIZ_ID,
        fileUrl: "https://example.com/term.pdf",
        contractType: "freelance",
        payRegime: "commission",
        salaryBaseHtg: 10000,
        generatedAt: "2026-07-25T12:00:00.000Z",
        status: "terminated",
      };

      const html = renderToStaticMarkup(
        <MetricsCards employee={emp} contract={terminatedContract} tw={{}} />
      );
      const text = extractText(html);

      expect(text).toContain("HYBRID");
      expect(text).toContain("CDI");
      expect(text).toContain("52");
      expect(text).not.toContain("FREELANCE");
    });
  });

  describe("MyWorkspace live integration for Card 1 & Card 2", () => {
    it("computes Card 1 presence metrics from attendanceLogs + attendanceRules even for OWNER role", () => {
      const now = new Date();
      const y = now.getFullYear();
      const m = String(now.getMonth() + 1).padStart(2, "0");
      const todayDate = `${y}-${m}-02`;
      const secondDate = `${y}-${m}-03`;

      const ownerEmp = makeEmployee({
        id: "emp_owner_1",
        firebase_uid: "uid_owner_1",
        role: "OWNER",
        baseSalary: 80000,
        paymentModel: "FIXED",
      });

      const attendance: AttendanceRecord[] = [
        {
          id: "att_1",
          employeeId: "uid_owner_1", // saved under firebase_uid instead of emp.id
          employeeName: ownerEmp.name,
          business_id: BIZ_ID,
          branchId: "branch_1",
          date: todayDate,
          checkIn: "08:00:00",
          checkOut: "16:00:00",
          plannedHours: 8,
          realHours: 8,
          variance: 0,
          status: "NORMAL",
        },
        {
          id: "att_2",
          employeeId: ownerEmp.id,
          employeeName: ownerEmp.name,
          business_id: BIZ_ID,
          branchId: "branch_1",
          date: secondDate,
          checkIn: "08:30:00",
          checkOut: "16:30:00",
          plannedHours: 8,
          realHours: 8,
          variance: 0,
          status: "LATE",
        },
      ];

      const html = renderToStaticMarkup(
        <MemoryRouter>
          <MyWorkspace
            employee={ownerEmp}
            employees={[ownerEmp]}
            attendanceRecords={attendance}
            attendanceRules={{
              standardHoursPerDay: 8,
              workingDays: [1, 2, 3, 4, 5],
            }}
          />
        </MemoryRouter>
      );
      const text = extractText(html);

      expect(text).toContain("16.0h");
      expect(text).toContain("50.0%"); // 1 LATE out of 2 logs
      expect(text).not.toContain("N/D assiduité mois");
      expect(text).not.toContain("JUILLET 2026");
    });

    it("combines payroll commissions and unclosed active sales commissions without double-counting closed periods", () => {
      const now = new Date();
      const y = now.getFullYear();
      const m = String(now.getMonth() + 1).padStart(2, "0");

      const seller = makeEmployee({
        id: "emp_seller_1",
        role: "EMPLOYEE",
        baseSalary: 15000,
        paymentModel: "HYBRID",
        payRegime: "hybrid",
        commissionRate: 0.1,
        contractType: "cdi",
      });

      const contracts: EmployeeContract[] = [
        {
          id: "con_old_term",
          employeeId: seller.id,
          business_id: BIZ_ID,
          fileUrl: "",
          contractType: "freelance",
          payRegime: "fixe",
          salaryBaseHtg: 5000,
          generatedAt: "2026-01-01T00:00:00.000Z",
          status: "terminated",
        },
        {
          id: "con_active_latest",
          employeeId: seller.id,
          business_id: BIZ_ID,
          fileUrl: "",
          contractType: "cdd",
          payRegime: "hybrid",
          salaryBaseHtg: 28000,
          commissionRate: 0.1,
          generatedAt: "2026-06-10T00:00:00.000Z",
          status: "active",
        },
      ];

      const closedPayroll: PayrollRecord = {
        id: "pr_q1",
        employeeId: seller.id,
        employeeName: seller.name,
        business_id: BIZ_ID,
        cycleId: `Q1_${y}-${m}`,
        status: "PAID",
        baseSalary: 14000,
        commissions: 1200,
        netPaid: 15200,
        period_start: `${y}-${m}-01`,
        period_end: `${y}-${m}-15`,
        paymentDate: `${y}-${m}-15`,
      } as any;

      const txs: LedgerTransaction[] = [
        // Inside Q1 closed payroll period -> must NOT be double counted
        {
          id: "tx_q1_closed",
          business_id: BIZ_ID,
          employeeId: seller.id,
          type: "INCOME",
          category: "Vente",
          amount: 12000,
          currency: "HTG",
          date: `${y}-${m}-10`,
          description: "Vente Q1",
          status: "POSTED",
        } as any,
        // Unclosed Q2 sale (10% of 8,000 = 800) -> MUST be added to Card 2 commissions
        {
          id: "tx_q2_open",
          business_id: BIZ_ID,
          employeeId: seller.id,
          type: "INCOME",
          category: "Vente",
          amount: 8000,
          currency: "HTG",
          date: `${y}-${m}-20`,
          description: "Vente Q2 en cours",
          status: "POSTED",
        } as any,
      ];

      const html = renderToStaticMarkup(
        <MemoryRouter>
          <MyWorkspace
            employee={seller}
            employees={[seller]}
            employeeContracts={contracts}
            payrollRecords={[closedPayroll]}
            transactions={txs}
            attendanceRules={{
              standardHoursPerDay: 8,
              workingDays: [1, 2, 3, 4, 5],
            }}
          />
        </MemoryRouter>
      );
      const text = extractText(html);

      // Should pick active contract (28 000 HTG, CDD, HYBRID) instead of terminated contract
      expect(text).toContain("28 000");
      expect(text).toContain("CDD");
      expect(text).toContain("HYBRID");
      // Total commissions = 1,200 (Q1 payroll) + 800 (Q2 unclosed sale) = 2,000 HTG
      expect(text).toContain("2 000");
    });

    it("preserves org-wide OWNER exclusion in AnalyticsEngine unless personal flag is enabled", () => {
      const owner = makeEmployee({ id: "own_1", role: "OWNER" });
      const att: AttendanceRecord[] = [
        {
          id: "a1",
          employeeId: "own_1",
          employeeName: owner.name,
          business_id: BIZ_ID,
          branchId: "branch_1",
          date: "2026-08-05",
          checkIn: "08:00:00",
          checkOut: "16:00:00",
          plannedHours: 8,
          realHours: 8,
          variance: 0,
          status: "NORMAL",
        },
      ];

      const orgSnap = AnalyticsEngine.generateSnapshot({
        period: "CUSTOM",
        customRange: { startDate: "2026-08-01", endDate: "2026-08-31" },
        employees: [owner],
        attendanceLogs: att,
        businessId: BIZ_ID,
        businessSettings: { standardHoursPerDay: 8, workingDays: [1, 2, 3, 4, 5] },
      });
      expect(orgSnap.employeeScorecards).toHaveLength(0);

      const personalSnap = AnalyticsEngine.generateSnapshot({
        period: "CUSTOM",
        customRange: { startDate: "2026-08-01", endDate: "2026-08-31" },
        employees: [owner],
        attendanceLogs: att,
        businessId: BIZ_ID,
        businessSettings: { standardHoursPerDay: 8, workingDays: [1, 2, 3, 4, 5] },
        includeNonOperationalForPersonalScorecard: true,
      });
      expect(personalSnap.employeeScorecards).toHaveLength(1);
      expect(personalSnap.employeeScorecards[0].totalHours).toBe(8);
    });
  });
});
