import { describe, it, expect } from "vitest";
import {
  calculateCheckInMetrics,
  calculateCheckOutMetrics,
  evaluateAttendanceRecordForDisplay,
  formatDateOnlyFR,
  resolvePayrollAttendanceDay,
  computeAttendancePeriodRange
} from "../../../domains/attendance/attendanceCalculator";
import { calculateAttendanceVariance, findEmployeeByQrPayload } from "../../../lib/attendanceSSOT";
import { AnalyticsEngine } from "../../../domains/analytics/services/AnalyticsEngine";
import type { AttendanceRecord, Employee } from "../../../types";

describe("Gate 12 — SSOT Attendance Calculator, Payroll Coherence & Analytics Alignment", () => {
  const defaultRules = {
    timezone: "America/Port-au-Prince",
    standardHoursPerDay: 8,
    lateToleranceMinutes: 15,
    scheduledStartTime: "08:00",
    scheduledEndTime: "17:00",
    unpaidBreakMinutes: 60,
    maxShiftHours: 16
  };

  describe("1. SSOT Calculator Scenarios", () => {
    it("computes normal day with unpaid break deduction accurately (08:00 -> 17:00 with 60m break = 8h)", () => {
      const checkIn = calculateCheckInMetrics({
        date: "2026-12-14",
        checkInTime: "08:00:00",
        rules: defaultRules
      });
      expect(checkIn.lateMinutes).toBe(0);
      expect(checkIn.status).toBe("IN_PROGRESS");

      const checkOut = calculateCheckOutMetrics({
        date: "2026-12-14",
        checkInIso: "2026-12-14T13:00:00.000Z", // 08:00 Port-au-Prince
        checkOutIso: "2026-12-14T22:00:00.000Z", // 17:00 Port-au-Prince
        checkInTime: "08:00:00",
        checkOutTime: "17:00:00",
        rules: defaultRules
      });
      expect(checkOut.actualHours).toBe(8);
      expect(checkOut.paidHours).toBe(8);
      expect(checkOut.unpaidBreakMinutes).toBe(60);
      expect(checkOut.overtimeMinutes).toBe(0);
      expect(checkOut.variance).toBe(0);
      expect(checkOut.status).toBe("NORMAL");
    });

    it("applies tenant lateToleranceMinutes (14m -> on time, 25m -> LATE)", () => {
      const withinTol = calculateCheckInMetrics({ date: "2026-12-14", checkInTime: "08:14:00", rules: defaultRules });
      expect(withinTol.lateMinutes).toBe(0);
      expect(withinTol.status).toBe("IN_PROGRESS");

      const beyondTol = calculateCheckInMetrics({ date: "2026-12-14", checkInTime: "08:25:00", rules: defaultRules });
      expect(beyondTol.lateMinutes).toBe(25);
      expect(beyondTol.status).toBe("LATE");
    });

    it("handles overnight shift crossing midnight without negative duration (22:00 -> 06:00)", () => {
      const overnight = calculateCheckOutMetrics({
        date: "2026-12-14",
        checkInIso: "2026-12-14T03:00:00.000Z", // 22:00 prev evening
        checkOutIso: "2026-12-14T11:00:00.000Z", // 06:00 next morning
        checkInTime: "22:00:00",
        checkOutTime: "06:00:00",
        shift: { startTime: "22:00", endTime: "06:00", unpaidBreakMinutes: 0, plannedHours: 8 },
        rules: { ...defaultRules, unpaidBreakMinutes: 0 }
      });
      expect(overnight.actualHours).toBe(8);
      expect(overnight.actualHours).toBeGreaterThan(0);
      expect(overnight.status).toBe("NORMAL");
    });

    it("preserves plannedHours = 0 without forcing 8h fallback", () => {
      expect(calculateAttendanceVariance(2, 0)).toBe(2);
      expect(calculateAttendanceVariance(0, 0)).toBe(0);

      const restDayPunch = calculateCheckOutMetrics({
        date: "2026-12-14",
        checkInTime: "09:00:00",
        checkOutTime: "11:00:00",
        checkInIso: "2026-12-14T14:00:00.000Z",
        checkOutIso: "2026-12-14T16:00:00.000Z",
        explicitPlannedHours: 0,
        rules: { ...defaultRules, unpaidBreakMinutes: 0 }
      });
      expect(restDayPunch.plannedHours).toBe(0);
      expect(restDayPunch.actualHours).toBe(2);
      expect(restDayPunch.variance).toBe(2);
    });

    it("flags shift exceeding maxShiftHours (16h) as FLAGGED with 0 credited hours", () => {
      const marathon = calculateCheckOutMetrics({
        date: "2026-12-14",
        checkInTime: "03:00:00",
        checkOutTime: "21:00:00",
        checkInIso: "2026-12-14T08:00:00.000Z",
        checkOutIso: "2026-12-15T02:00:00.000Z", // 18 hours
        rules: { ...defaultRules, unpaidBreakMinutes: 0, maxShiftHours: 16 }
      });
      expect(marathon.status).toBe("FLAGGED");
      expect(marathon.actualHours).toBe(0);
      expect(marathon.paidHours).toBe(0);
      expect(marathon.isFlagged).toBe(true);
    });

    it("distinguishes today's open session (IN_PROGRESS, not anomaly) from past unclosed session (INCOMPLETE, anomaly)", () => {
      const todayOpen = evaluateAttendanceRecordForDisplay(
        {
          id: "att_today",
          employeeId: "emp_1",
          business_id: "biz_1",
          date: "2026-12-15",
          checkIn: "08:05:00",
          checkOut: null,
          plannedHours: 8,
          realHours: 0,
          variance: -8,
          status: "NORMAL"
        },
        "2026-12-15",
        defaultRules
      );
      expect(todayOpen.effectiveStatus).toBe("IN_PROGRESS");
      expect(todayOpen.isAnomaly).toBe(false);
      expect(todayOpen.actualHours).toBe(0);

      const yesterdayOpen = evaluateAttendanceRecordForDisplay(
        {
          id: "att_yest",
          employeeId: "emp_1",
          business_id: "biz_1",
          date: "2026-12-14",
          checkIn: "08:05:00",
          checkOut: null,
          plannedHours: 8,
          realHours: 0,
          variance: -8,
          status: "NORMAL"
        },
        "2026-12-15",
        defaultRules
      );
      expect(yesterdayOpen.effectiveStatus).toBe("INCOMPLETE");
      expect(yesterdayOpen.isAnomaly).toBe(true);
      expect(yesterdayOpen.actualHours).toBe(0);
    });

    it("formats YYYY-MM-DD dates in FR without UTC timezone shift", () => {
      expect(formatDateOnlyFR("2026-12-01")).toBe("01/12/2026");
      expect(formatDateOnlyFR("2026-01-01")).toBe("01/01/2026");
      expect(formatDateOnlyFR("")).toBe("Non disponible");
    });

    it("computes THIS_QUINZAINE period range aligned on active PayrollCycle", () => {
      const range = computeAttendancePeriodRange({
        preset: "THIS_QUINZAINE",
        todayDateStr: "2026-12-15",
        payrollCycles: [
          {
            id: "cyc_1",
            business_id: "biz_1",
            startDate: "2026-12-01",
            endDate: "2026-12-15",
            status: "OPEN"
          } as any
        ]
      });
      expect(range.startDate).toBe("2026-12-01");
      expect(range.endDate).toBe("2026-12-15");
    });
  });

  describe("2. Payroll Coherence (Zero False 8h Credit on Incomplete/Flagged/Unpaid Excused)", () => {
    it("credits 0 paid hours for missing checkOut, FLAGGED, INCOMPLETE, ABSENT, and unpaid EXCUSED", () => {
      const base: Partial<AttendanceRecord> = {
        id: "att_p",
        employeeId: "emp_1",
        business_id: "biz_1",
        date: "2026-12-10",
        plannedHours: 8
      };

      const missingOut = resolvePayrollAttendanceDay(
        { ...base, checkIn: "08:00:00", checkOut: null, realHours: 0, status: "NORMAL" },
        "2026-12-15",
        defaultRules
      );
      expect(missingOut.workedHours).toBe(0);
      expect(missingOut.paidHours).toBe(0);
      expect(missingOut.hasBlockingAnomaly).toBe(true);

      const flagged = resolvePayrollAttendanceDay(
        { ...base, checkIn: "08:00:00", checkOut: "23:59:00", realHours: 18, status: "FLAGGED" },
        "2026-12-15",
        defaultRules
      );
      expect(flagged.paidHours).toBe(0);
      expect(flagged.hasBlockingAnomaly).toBe(true);

      const unpaidExcused = resolvePayrollAttendanceDay(
        { ...base, checkIn: "", checkOut: null, realHours: 0, status: "EXCUSED" } as any,
        "2026-12-15",
        { ...defaultRules, excusedPaid: false }
      );
      expect(unpaidExcused.paidHours).toBe(0);
      expect(unpaidExcused.isUnjustifiedAbsence).toBe(false);
      expect(unpaidExcused.isExcusedUnpaid).toBe(true);

      const paidExcused = resolvePayrollAttendanceDay(
        { ...base, checkIn: "", checkOut: null, realHours: 0, status: "EXCUSED" } as any,
        "2026-12-15",
        { ...defaultRules, excusedPaid: true }
      );
      expect(paidExcused.paidHours).toBe(8);
      expect(paidExcused.isExcusedPaid).toBe(true);
    });

    it("computes tardiness penalty minutes strictly from tenant rules", () => {
      const late = resolvePayrollAttendanceDay(
        {
          id: "att_late",
          employeeId: "emp_1",
          business_id: "biz_1",
          date: "2026-12-10",
          checkIn: "08:30:00",
          checkOut: "17:00:00",
          plannedHours: 8,
          realHours: 7.5,
          lateMinutes: 30,
          status: "LATE"
        },
        "2026-12-15",
        defaultRules
      );
      expect(late.lateMinutes).toBe(30);
      expect(late.workedHours).toBe(7.5);
    });
  });

  describe("3. QR Homonym Protection & AnalyticsEngine MTD Alignment", () => {
    it("findEmployeeByQrPayload refuses ambiguous homonym name fallback", () => {
      const employees: Employee[] = [
        { id: "emp_1", name: "Jean Pierre", email: "jean1@test.com", role: "EMPLOYEE", business_id: "b1" } as any,
        { id: "emp_2", name: "Jean Pierre", email: "jean2@test.com", role: "EMPLOYEE", business_id: "b1" } as any
      ];
      expect(findEmployeeByQrPayload("Jean Pierre", employees)).toBeNull();
      expect(findEmployeeByQrPayload("emp_2", employees)?.id).toBe("emp_2");
      expect(findEmployeeByQrPayload("jean1@test.com", employees)?.id).toBe("emp_1");
    });

    it("AnalyticsEngine evaluates MTD range without flagging day 3 of month as underperformance", () => {
      const emp: Employee = {
        id: "emp_mtd",
        name: "Marie Claire",
        email: "marie@test.com",
        role: "EMPLOYEE",
        business_id: "biz_1",
        departmentId: "d1",
        branchId: "b1",
        status: "ACTIVE",
        isActive: true,
        baseSalary: 30000,
        paymentModel: "FIXED",
        hireDate: "2026-01-01"
      } as any;

      const att: AttendanceRecord[] = [
        {
          id: "a1",
          employeeId: "emp_mtd",
          employeeName: "Test MTD",
          branchId: "b1",
          business_id: "biz_1",
          date: "2026-12-01",
          checkIn: "08:00:00",
          checkOut: "17:00:00",
          plannedHours: 8,
          realHours: 8,
          variance: 0,
          status: "NORMAL"
        },
        {
          id: "a2",
          employeeId: "emp_mtd",
          employeeName: "Test MTD",
          branchId: "b1",
          business_id: "biz_1",
          date: "2026-12-02",
          checkIn: "08:00:00",
          checkOut: "17:00:00",
          plannedHours: 8,
          realHours: 8,
          variance: 0,
          status: "NORMAL"
        },
        {
          id: "a3",
          employeeId: "emp_mtd",
          employeeName: "Test MTD",
          branchId: "b1",
          business_id: "biz_1",
          date: "2026-12-03",
          checkIn: "08:00:00",
          checkOut: "17:00:00",
          plannedHours: 8,
          realHours: 8,
          variance: 0,
          status: "NORMAL"
        }
      ];

      const snap = AnalyticsEngine.generateSnapshot({
        period: "CUSTOM",
        customRange: { startDate: "2026-12-01", endDate: "2026-12-03" },
        employees: [emp],
        transactions: [],
        attendanceLogs: att,
        payrollRecords: [],
        branches: [],
        departments: [],
        contracts: [],
        businessId: "biz_1",
        language: "fr",
        businessSettings: { workingDays: [1, 2, 3, 4, 5], standardHoursPerDay: 8 },
        includeNonOperationalForPersonalScorecard: true
      });

      const sc = snap.employeeScorecards[0];
      expect(sc.totalHours).toBe(24);
      expect(sc.attendanceConsistencyScore).toBe(100);
      expect(sc.underperformanceSignal).toBe(false);
    });
  });
});
