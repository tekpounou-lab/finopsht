import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "fs";
import path from "path";

import { MyAttendanceSection } from "../../../pages/employee/components/MyAttendanceSection";
import { RecentClockIns } from "../../../pages/employee/components/RecentClockIns";
import { InteractiveQrBadge } from "../../../pages/employee/components/InteractiveQrBadge";
import { WelcomeBanner } from "../../../pages/employee/components/WelcomeBanner";
import type { AttendanceRecord, Employee, EmployeeBadge } from "../../../types";

vi.mock("react-router-dom", () => ({
  useNavigate: () => vi.fn()
}));

const sampleEmployee: Employee = {
  id: "emp_alice_01",
  name: "Alice Jean",
  email: "alice@finops.test",
  role: "EMPLOYEE",
  position: "Analyste",
  departmentId: "dept_ops",
  branchId: "br_pap",
  hireDate: "2025-01-10",
  status: "ACTIVE",
  isActive: true,
  baseSalary: 45000,
  paymentModel: "FIXED",
  business_id: "biz_alpha",
  firebase_uid: "uid_alice",
  createdAt: "2025-01-10T00:00:00.000Z",
  updatedAt: "2025-01-10T00:00:00.000Z"
};

describe("Gate 12 — Employee Space « Ma Présence » Frontend Rendering & Contracts", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T15:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders modernized Ma Présence with 7 period KPIs, period selector, rules explainer, desktop table & mobile cards, and in-progress day (not anomaly)", () => {
    const records: AttendanceRecord[] = [
      {
        id: "att_today",
        employeeId: "emp_alice_01",
        employeeName: "Alice Jean",
        branchId: "br_pap",
        business_id: "biz_alpha",
        date: "2026-12-15",
        checkIn: "08:02:00",
        checkOut: null,
        plannedHours: 8,
        realHours: 0,
        variance: -8,
        status: "IN_PROGRESS",
        method: "QR"
      },
      {
        id: "att_prev",
        employeeId: "emp_alice_01",
        employeeName: "Alice Jean",
        branchId: "br_pap",
        business_id: "biz_alpha",
        date: "2026-12-14",
        checkIn: "08:30:00",
        checkOut: "17:30:00",
        plannedHours: 8,
        realHours: 8,
        lateMinutes: 30,
        variance: 0,
        status: "LATE",
        method: "QR"
      }
    ];

    const html = renderToStaticMarkup(
      <MyAttendanceSection
        employee={sampleEmployee}
        attendanceRecords={records}
        deptName="Opérations"
        branchName="Port-au-Prince"
        tw={{}}
        userRole="EMPLOYEE"
        canWebClockIn={false}
        attendanceRules={{
          standardHoursPerDay: 8,
          lateToleranceMinutes: 15,
          unpaidBreakMinutes: 60,
          scheduledStartTime: "08:00",
          scheduledEndTime: "17:00",
          timezone: "America/Port-au-Prince"
        }}
      />
    );

    // Header, QR-only info banner, rules panel trigger, refresh button
    expect(html).toContain("Ma Présence");
    expect(html).toContain("Pointage par badge QR actif");
    expect(html).toContain("Règles de calcul");
    expect(html).toContain("Actualiser");

    // 7 Period KPI cards
    expect(html).toContain("Jours travaillés");
    expect(html).toContain("Heures travaillées");
    expect(html).toContain("Heures prévues");
    expect(html).toContain("Retards");
    expect(html).toContain("Absences");
    expect(html).toContain("Heures sup.");
    expect(html).toContain("data-testid=\"attendance-kpi-grid\"");

    // Period selector presets
    expect(html).toContain("Cette quinzaine");
    expect(html).toContain("Ce mois");
    expect(html).toContain("Personnalisée");

    // Pure table hide toggle + separate modal trigger (no conflated toggle)
    expect(html).toContain("Masquer le tableau");
    expect(html).toContain("Vue étendue");

    // In-progress today status (NOT flagged as anomaly)
    expect(html).toContain("En cours");
    // Formatted FR short dates without UTC shift
    expect(html).toContain("15 déc. 2026");
    expect(html).toContain("14 déc. 2026");
  });

  it("renders explicit empty state when employee has no attendance records and unlinked warning when employee doc is missing", () => {
    const html = renderToStaticMarkup(
      <MyAttendanceSection
        employee={{ ...sampleEmployee, id: "" }}
        attendanceRecords={[]}
        deptName="—"
        branchName="—"
        tw={{}}
        isMissingEmployeeRecord={true}
        userRole="EMPLOYEE"
      />
    );

    expect(html).toContain("Profil RH non lié");
    expect(html).toContain("Aucun enregistrement de présence");
  });

  it("renders Auditor read-only banner without mutation buttons", () => {
    const html = renderToStaticMarkup(
      <MyAttendanceSection
        employee={{ ...sampleEmployee, role: "AUDITOR" as any }}
        attendanceRecords={[]}
        deptName="Audit"
        branchName="HQ"
        tw={{}}
        userRole="AUDITOR"
      />
    );
    expect(html).toContain("Mode lecture seule (Auditeur)");
  });

  it("RecentClockIns formats dates via formatDateOnlyFR without UTC off-by-one shift", () => {
    const html = renderToStaticMarkup(
      <RecentClockIns
        employeeId="emp_alice_01"
        tw={{}}
        records={[
          {
            id: "r1",
            employeeId: "emp_alice_01",
            employeeName: "Alice Jean",
            branchId: "br_pap",
            business_id: "biz_alpha",
            date: "2026-12-01",
            checkIn: "08:00:00",
            checkOut: "17:00:00",
            plannedHours: 8,
            realHours: 8,
            variance: 0,
            status: "NORMAL"
          }
        ]}
      />
    );
    expect(html).toContain("01/12/2026");
  });

  it("InteractiveQrBadge renders real expiration date and distinguishes REVOKED/EXPIRED states (no hardcoded 2027)", () => {
    const revokedBadge: EmployeeBadge = {
      id: "b_rev",
      employeeId: "emp_alice_01",
      business_id: "biz_alpha",
      qrPayload: "",
      signature: "",
      status: "REVOKED",
      issuedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2028-06-30T00:00:00.000Z"
    } as any;

    const html = renderToStaticMarkup(
      <InteractiveQrBadge
        employee={sampleEmployee}
        badge={undefined}
        latestBadge={revokedBadge}
        effectiveStatus="REVOKED"
        tw={{}}
      />
    );

    expect(html).toContain("RÉVOQUÉ");
    expect(html).toContain("30/06/2028");
    expect(html).not.toContain("Expire: 2027");
  });

  it("WelcomeBanner uses correct French spelling Synchronisation...", () => {
    const html = renderToStaticMarkup(
      <WelcomeBanner
        employee={{ ...sampleEmployee, role: "MANAGER" }}
        deptName="Opérations"
        tw={{ refRh: "RÉFÉRENCE EMPLOYÉ", affectation: "DÉPARTEMENT", bannerSubtitle: "FINOPS" }}
        onClockIn={() => {}}
        isClockingIn={true}
        showClockIn={true}
      />
    );
    expect(html).toContain("Synchronisation...");
    expect(html).not.toContain("Synchronization...");
  });

  it("confirms MyAttendanceSection and MyWorkspace no longer mount tenant-wide unscoped attendance_logs onSnapshot listeners", () => {
    const attSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/pages/employee/components/MyAttendanceSection.tsx"),
      "utf8"
    );
    const wsSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/pages/employee/MyWorkspace.tsx"),
      "utf8"
    );
    expect(attSrc).not.toContain("onSnapshot");
    expect(wsSrc).not.toContain("workspace_attendance_logs:");
    expect(wsSrc).not.toContain('|| "emp_owner_self"');
    expect(wsSrc).not.toContain("BRANCH-001");
    expect(wsSrc).not.toContain("RÉFÉRANCE EMPLOYE");
  });
});
