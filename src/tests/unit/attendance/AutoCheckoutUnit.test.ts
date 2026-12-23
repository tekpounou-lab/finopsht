// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  AUTO_CHECKOUT_RULE_DEFAULT_8H,
  AUTO_CHECKOUT_RULE_SCHEDULE,
  addCalendarDays,
  isAutoCheckoutDue,
  resolveAutoCheckoutTarget,
  zonedLocalDateTimeToUtcMs
} from "../../../domains/attendance/autoCheckoutCalculator";
import { evaluateAttendanceRecordForDisplay } from "../../../domains/attendance/attendanceCalculator";

describe("Auto-Checkout Pure Calculator Unit Suite", () => {
  const TZ_HT = "America/Port-au-Prince"; // UTC-5 in December
  const TZ_PARIS = "Europe/Paris"; // UTC+1 in December

  it("1. check-in 08:00 with schedule 08:00–17:00 -> auto-checkout at 17:00 (EMPLOYEE_SCHEDULE)", () => {
    const checkInMs = zonedLocalDateTimeToUtcMs("2026-12-10", "08:00:00", TZ_HT);
    const target = resolveAutoCheckoutTarget({
      checkInTimestampMs: checkInMs,
      checkInDate: "2026-12-10",
      checkInTime: "08:00:00",
      timezone: TZ_HT,
      scheduleSnapshot: {
        id: "shift_day_1",
        name: "Journée",
        startTime: "08:00",
        endTime: "17:00",
        source: "SESSION_SNAPSHOT"
      }
    });

    expect(target.ruleApplied).toBe(AUTO_CHECKOUT_RULE_SCHEDULE);
    expect(target.effectiveCheckOutDate).toBe("2026-12-10");
    expect(target.effectiveCheckOutTime).toBe("17:00:00");
    expect(target.isOvernightShift).toBe(false);
    expect(target.scheduleSnapshotUsed.shiftId).toBe("shift_day_1");
    expect(target.scheduleSnapshotUsed.scheduleSource).toBe("SESSION_SNAPSHOT");
    expect(isAutoCheckoutDue(target, zonedLocalDateTimeToUtcMs("2026-12-10", "16:59:59", TZ_HT))).toBe(false);
    expect(isAutoCheckoutDue(target, zonedLocalDateTimeToUtcMs("2026-12-10", "17:00:00", TZ_HT))).toBe(true);
  });

  it("2. check-in 08:00 without schedule -> auto-checkout at 16:00 (DEFAULT_8_HOURS)", () => {
    const checkInMs = zonedLocalDateTimeToUtcMs("2026-12-10", "08:00:00", TZ_HT);
    const target = resolveAutoCheckoutTarget({
      checkInTimestampMs: checkInMs,
      checkInDate: "2026-12-10",
      checkInTime: "08:00:00",
      timezone: TZ_HT,
      scheduleSnapshot: null
    });

    expect(target.ruleApplied).toBe(AUTO_CHECKOUT_RULE_DEFAULT_8H);
    expect(target.effectiveCheckOutDate).toBe("2026-12-10");
    expect(target.effectiveCheckOutTime).toBe("16:00:00");
    expect(target.isOvernightShift).toBe(false);
    expect(target.scheduleSnapshotUsed.fallbackReason).toBe("NO_APPLICABLE_SCHEDULE");
  });

  it("3. check-in 22:00 without schedule -> auto-checkout at 06:00 next day (overnight)", () => {
    const checkInMs = zonedLocalDateTimeToUtcMs("2026-12-10", "22:00:00", TZ_HT);
    const target = resolveAutoCheckoutTarget({
      checkInTimestampMs: checkInMs,
      checkInDate: "2026-12-10",
      checkInTime: "22:00:00",
      timezone: TZ_HT,
      scheduleSnapshot: null
    });

    expect(target.ruleApplied).toBe(AUTO_CHECKOUT_RULE_DEFAULT_8H);
    expect(target.effectiveCheckOutDate).toBe("2026-12-11");
    expect(target.effectiveCheckOutTime).toBe("06:00:00");
    expect(target.isOvernightShift).toBe(true);
  });

  it("4. overnight schedule 22:00–06:00 stays open at midnight and closes at 06:00 next day", () => {
    const checkInMs = zonedLocalDateTimeToUtcMs("2026-12-10", "22:05:00", TZ_HT);
    const target = resolveAutoCheckoutTarget({
      checkInTimestampMs: checkInMs,
      checkInDate: "2026-12-10",
      checkInTime: "22:05:00",
      timezone: TZ_HT,
      scheduleSnapshot: {
        id: "shift_night_1",
        name: "Nuit",
        startTime: "22:00",
        endTime: "06:00",
        source: "SESSION_SNAPSHOT"
      }
    });

    expect(target.ruleApplied).toBe(AUTO_CHECKOUT_RULE_SCHEDULE);
    expect(target.effectiveCheckOutDate).toBe("2026-12-11");
    expect(target.effectiveCheckOutTime).toBe("06:00:00");
    expect(target.isOvernightShift).toBe(true);

    // Midnight sweep must NOT close overnight shift before 06:00
    expect(isAutoCheckoutDue(target, zonedLocalDateTimeToUtcMs("2026-12-11", "00:00:00", TZ_HT))).toBe(false);
    expect(isAutoCheckoutDue(target, zonedLocalDateTimeToUtcMs("2026-12-11", "05:59:59", TZ_HT))).toBe(false);
    expect(isAutoCheckoutDue(target, zonedLocalDateTimeToUtcMs("2026-12-11", "06:00:00", TZ_HT))).toBe(true);
  });

  it("5. incomplete schedule falls back cleanly to DEFAULT_8_HOURS with explicit fallbackReason", () => {
    const checkInMs = zonedLocalDateTimeToUtcMs("2026-12-10", "09:00:00", TZ_HT);
    const target = resolveAutoCheckoutTarget({
      checkInTimestampMs: checkInMs,
      checkInDate: "2026-12-10",
      checkInTime: "09:00:00",
      timezone: TZ_HT,
      scheduleSnapshot: {
        id: "shift_partial",
        startTime: "09:00",
        endTime: null,
        source: "SHIFT_LOOKUP"
      }
    });

    expect(target.ruleApplied).toBe(AUTO_CHECKOUT_RULE_DEFAULT_8H);
    expect(target.effectiveCheckOutTime).toBe("17:00:00");
    expect(target.scheduleSnapshotUsed.fallbackReason).toBe("INCOMPLETE_SCHEDULE");
  });

  it("6. respects each company's own timezone (America/Port-au-Prince vs Europe/Paris)", () => {
    const parisCheckIn = zonedLocalDateTimeToUtcMs("2026-12-10", "08:00:00", TZ_PARIS);
    const htCheckIn = zonedLocalDateTimeToUtcMs("2026-12-10", "08:00:00", TZ_HT);
    // Paris is UTC+1, Port-au-Prince is UTC-5 -> 6 hours difference
    expect((htCheckIn - parisCheckIn) / 3600_000).toBe(6);

    const parisTarget = resolveAutoCheckoutTarget({
      checkInTimestampMs: parisCheckIn,
      checkInDate: "2026-12-10",
      timezone: TZ_PARIS,
      scheduleSnapshot: { startTime: "08:00", endTime: "17:00" }
    });
    expect(parisTarget.effectiveCheckOutTime).toBe("17:00:00");
    // At 16:30 Paris time (10:30 HT), Paris is NOT due yet; at 17:00 Paris time, Paris IS due
    expect(isAutoCheckoutDue(parisTarget, zonedLocalDateTimeToUtcMs("2026-12-10", "16:30:00", TZ_PARIS))).toBe(false);
    expect(isAutoCheckoutDue(parisTarget, zonedLocalDateTimeToUtcMs("2026-12-10", "17:00:00", TZ_PARIS))).toBe(true);
    expect(addCalendarDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("7. evaluateAttendanceRecordForDisplay preserves calculated hours for AUTO_CLOSED records", () => {
    const evaluated = evaluateAttendanceRecordForDisplay(
      {
        date: "2026-12-10",
        checkIn: "08:00:00",
        checkOut: "16:00:00",
        status: "AUTO_CLOSED",
        checkOutSource: "AUTOMATIC",
        autoCheckout: true,
        autoFlagged: true,
        plannedHours: 8,
        actualHours: 8,
        paidHours: 8,
        grossHours: 8,
        variance: 0
      },
      "2026-12-11"
    );
    expect(evaluated.effectiveStatus).toBe("FLAGGED");
    expect(evaluated.actualHours).toBe(8);
    expect(evaluated.paidHours).toBe(8);
    expect(evaluated.isFlagged).toBe(true);
    expect(evaluated.isIncomplete).toBe(true);
    expect(evaluated.canJustify).toBe(true);
    expect(evaluated.countsAsWorkedDay).toBe(true);
  });
});
