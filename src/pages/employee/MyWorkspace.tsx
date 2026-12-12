import React, { useState, useMemo } from "react";
import { createPortal } from "react-dom";
import { 
  Employee, 
  Role,
  AttendanceRecord, 
  EmployeeBadge, 
  EmployeeContract, 
  Department, 
  LeaveRecord, 
  PayrollRecord,
  LedgerTransaction,
  OvertimeRequest,
  AbsenceEvent,
  PayrollInputSnapshot
} from "../../types";
import { AttendanceRepository } from "../../repositories/AttendanceRepository";
import { BadgeRepository } from "../../repositories/BadgeRepository";
import { auth } from "../../lib/firebase";
import { getDeviceLocalDate, getDeviceLocalTime } from "../../lib/attendanceSSOT";
import { AnalyticsEngine, resolveEmployeeContractualHours } from "../../domains/analytics/services/AnalyticsEngine";
import { toast } from "sonner";
import { motion, AnimatePresence } from "motion/react";
import { 
  Home, 
  User,
  Briefcase,
  DollarSign,
  Calendar, 
  Clock, 
  ShieldCheck, 
  CalendarDays, 
  FileText, 
  Bell, 
  Activity, 
  Users,
  TrendingUp,
  Receipt,
  X
} from "lucide-react";

import { WelcomeBanner } from "./components/WelcomeBanner";
import { MetricsCards } from "./components/MetricsCards";
import { InteractiveQrBadge } from "./components/InteractiveQrBadge";
import { LeaveWorkflowManager } from "./components/LeaveWorkflowManager";
import { LeaveRequestModal } from "./components/LeaveRequestModal";

import { useIdentity } from "../../modules/identity/IdentityContext";

import { MyProfileSection } from "./components/MyProfileSection";
import { MyEmploymentSection } from "./components/MyEmploymentSection";
import { MyPayrollSection } from "./components/MyPayrollSection";
import { MySalesAndExpensesSection } from "./components/MySalesAndExpensesSection";
import { MyScheduleSection } from "./components/MyScheduleSection";
import { MyAttendanceSection } from "./components/MyAttendanceSection";
import { MyBadgeSection } from "./components/MyBadgeSection";
import { MyDocumentsSection } from "./components/MyDocumentsSection";
import { MyNotificationsSection } from "./components/MyNotificationsSection";
import { MyActivitySection } from "./components/MyActivitySection";
import { SupervisorWorkspaceSection } from "./components/SupervisorWorkspaceSection";

export interface MyWorkspaceProps {
  employee?: Employee;
  badge?: EmployeeBadge;
  contract?: EmployeeContract;
  employees?: Employee[];
  branches?: any[];
  events?: any[];
  forensicLogs?: any[];
  employeeContracts?: EmployeeContract[];
  employeeBadges?: EmployeeBadge[];
  attendanceRecords?: AttendanceRecord[];
  payrollRecords?: PayrollRecord[];
  leaves?: LeaveRecord[];
  shifts?: any[];
  transactions?: LedgerTransaction[];
  overtimeRequests?: OvertimeRequest[];
  absenceEvents?: AbsenceEvent[];
  payrollInputsSnapshots?: PayrollInputSnapshot[];
  departments?: Department[];
  onAddAttendanceSim?: (rec: AttendanceRecord) => void;
  onAddLeaveRequestSim?: (leave: LeaveRecord) => void;
  language?: "fr" | "ht" | "en";
  businessSettings?: any;
}

const defaultEmployee: Employee = {
  id: "emp_default",
  name: "Collaborateur",
  email: "collaborateur@finops.erp",
  role: "EMPLOYEE",
  position: "Collaborateur",
  departmentId: "dept_gen",
  branchId: "branch_main",
  hireDate: new Date().toISOString().split("T")[0],
  status: "ACTIVE",
  isActive: true,
  baseSalary: 0,
  paymentModel: "FIXED",
  business_id: "BIZ_MAIN",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

export function MyWorkspace({
  employee,
  badge,
  contract,
  employees = [],
  branches = [],
  events = [],
  forensicLogs = [],
  employeeContracts = [],
  employeeBadges = [],
  attendanceRecords = [],
  payrollRecords = [],
  leaves = [],
  shifts = [],
  transactions = [],
  overtimeRequests = [],
  absenceEvents = [],
  payrollInputsSnapshots = [],
  departments = [],
  onAddAttendanceSim,
  onAddLeaveRequestSim,
  language = "fr",
  businessSettings,
}: MyWorkspaceProps) {
  const [activeTab, setActiveTab] = useState<
    | "dashboard"
    | "profile"
    | "employment"
    | "payroll"
    | "sales"
    | "schedule"
    | "attendance"
    | "badge"
    | "leaves"
    | "documents"
    | "notifications"
    | "activity"
    | "supervisor"
  >("dashboard");

  const [isClockingIn, setIsClockingIn] = useState(false);
  const [isLeaveRequestModalOpen, setIsLeaveRequestModalOpen] = useState(false);
  const [localTransactions, setLocalTransactions] = useState<LedgerTransaction[]>(transactions);
  const [localLeaves, setLocalLeaves] = useState<LeaveRecord[]>(leaves);
  const [fetchedBadge, setFetchedBadge] = useState<EmployeeBadge | undefined>(undefined);
  const [isLoadingBadge, setIsLoadingBadge] = useState(false);

  // Sync prop changes
  React.useEffect(() => {
    setLocalTransactions(transactions);
  }, [transactions]);

  React.useEffect(() => {
    setLocalLeaves((prev) => {
      const merged = new Map<string, LeaveRecord>();
      prev.forEach((l) => {
        if (l?.id) merged.set(l.id, l);
      });
      (leaves || []).forEach((l) => {
        if (l?.id) merged.set(l.id, l);
      });
      return Array.from(merged.values());
    });
  }, [leaves]);

  const handleLeaveCreated = React.useCallback(
    (newLeave: LeaveRecord) => {
      if (newLeave?.id) {
        setLocalLeaves((prev) => {
          const filtered = prev.filter((l) => l.id !== newLeave.id);
          return [newLeave, ...filtered];
        });
      }
      onAddLeaveRequestSim?.(newLeave);
    },
    [onAddLeaveRequestSim]
  );

  const identityContext = useIdentity();
  const identity = identityContext?.identity;

  const safeEmployeeList = useMemo(() => employees || [], [employees]);

  // Single Source of Truth Identity Resolution
  const resolvedEmployee: Employee = useMemo(() => {
    const curUid = identity?.user_uid;
    const curEmail = identity?.email?.toLowerCase().trim();
    const identityEmpId = identity?.employee?.id;

    // A. Priority 1: Check if identity snapshot has a resolved employee record that matches safeEmployeeList
    if (identity?.employee) {
      const matchInList = safeEmployeeList.find(
        (e) =>
          e.id === identity.employee?.id ||
          (e as any).employee_id === identity.employee?.id ||
          (e.firebase_uid && identity.employee?.firebase_uid && e.firebase_uid === identity.employee.firebase_uid) ||
          (e.email && identity.employee?.email && e.email.toLowerCase().trim() === identity.employee.email.toLowerCase().trim())
      );
      if (matchInList) return matchInList;
      return identity.employee;
    }

    // B. Priority 2: Match logged-in user in safeEmployeeList by user_uid, firebase_uid, employee_id, or email
    if (curUid || curEmail || identityEmpId) {
      const matched = safeEmployeeList.find(
        (e) =>
          (curUid && (e.firebase_uid === curUid || e.id === curUid)) ||
          (identityEmpId && (e.id === identityEmpId || (e as any).employee_id === identityEmpId)) ||
          (curEmail && e.email && e.email.toLowerCase().trim() === curEmail)
      );
      if (matched) return matched;
    }

    // C. Priority 3: Check if employee prop matches current user or is explicitly provided
    if (
      employee &&
      ((curUid && (employee.firebase_uid === curUid || employee.id === curUid)) ||
       (curEmail && employee.email && employee.email.toLowerCase().trim() === curEmail) ||
       !safeEmployeeList.length)
    ) {
      return employee;
    }

    // D. Priority 4: Synthesize profile for logged-in user (OWNER/ADMIN/MANAGER)
    const fallbackBizId = identity?.business?.id || employee?.business_id || "BIZ_MAIN";
    return {
      id: identityEmpId || curUid || employee?.id || "emp_owner_self",
      name: identity?.displayName || identity?.userProfile?.name || curEmail?.split("@")[0] || employee?.name || "Propriétaire",
      email: curEmail || employee?.email || "collaborateur@finops.erp",
      role: (identity?.role || employee?.role || "EMPLOYEE") as Role,
      position: (identity?.role || employee?.role) === "OWNER" ? "Propriétaire / Direction Générale" : "Membre de la Direction",
      departmentId: employee?.departmentId || "dept_exec",
      branchId: employee?.branchId || fallbackBizId,
      hireDate: employee?.hireDate || new Date().toISOString().split("T")[0],
      status: "ACTIVE",
      isActive: true,
      baseSalary: employee?.baseSalary || 0,
      paymentModel: employee?.paymentModel || "FIXED",
      business_id: fallbackBizId,
      firebase_uid: curUid || employee?.firebase_uid,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }, [identity, safeEmployeeList, employee]);

  // Audit Log
  React.useEffect(() => {
    console.debug(
      `[MyWorkspace] Loading workspace data for employeeId: ${resolvedEmployee.id}, email: ${resolvedEmployee.email}, businessId: ${resolvedEmployee.business_id}, role: ${resolvedEmployee.role}`
    );
  }, [resolvedEmployee.id, resolvedEmployee.email, resolvedEmployee.business_id, resolvedEmployee.role]);

  // Single Source of Truth Badge Resolution — strictly ACTIVE and non-expired
  const isStrictActiveBadge = (b: any): boolean => {
    if (!b) return false;
    if (String(b.status || "").trim().toUpperCase() !== "ACTIVE") return false;
    if (b.expiresAt) {
      const ts = new Date(b.expiresAt).getTime();
      if (Number.isFinite(ts) && ts < Date.now()) return false;
    }
    return Boolean(b.signature && b.qrPayload);
  };

  const propActiveBadge =
    (isStrictActiveBadge(badge) ? badge : undefined) ||
    employeeBadges.find(
      (b) =>
        isStrictActiveBadge(b) &&
        (b.id === resolvedEmployee.badgeId ||
          b.employeeId === resolvedEmployee.id ||
          (b as any).employee_id === resolvedEmployee.id ||
          (resolvedEmployee.firebase_uid && b.employeeId === resolvedEmployee.firebase_uid) ||
          (resolvedEmployee.email &&
            (b as any).email &&
            (b as any).email.toLowerCase().trim() === resolvedEmployee.email.toLowerCase().trim()))
    );

  React.useEffect(() => {
    if (propActiveBadge) {
      setIsLoadingBadge(false);
      return;
    }
    if (!resolvedEmployee?.id || !resolvedEmployee?.business_id || resolvedEmployee.id === "emp_default") {
      return;
    }

    let cancelled = false;
    setIsLoadingBadge(true);
    BadgeRepository.getBadgeByEmployee(resolvedEmployee.id, resolvedEmployee.business_id)
      .then((found) => {
        if (!cancelled && found && isStrictActiveBadge(found)) {
          setFetchedBadge(found);
        }
      })
      .catch((err) => {
        console.warn("[MyWorkspace] Fallback badge lookup failed:", err);
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingBadge(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [propActiveBadge, resolvedEmployee?.id, resolvedEmployee?.business_id]);

  const activeBadge = propActiveBadge || (isStrictActiveBadge(fetchedBadge) ? fetchedBadge : undefined);

  // Single Source of Truth Contract Resolution
  const activeContract =
    contract ||
    employeeContracts.find(
      (c) =>
        c.employeeId === resolvedEmployee.id ||
        (c as any).employee_id === resolvedEmployee.id ||
        (resolvedEmployee.email && (c as any).email && (c as any).email.toLowerCase().trim() === resolvedEmployee.email.toLowerCase().trim())
    );

  // Department & Branch Resolvers
  const deptObj = departments.find((d) => d.id === resolvedEmployee.departmentId);
  const deptName = deptObj ? deptObj.name : "Département Général";

  const branchObj = branches.find((b) => b.id === resolvedEmployee.branchId);
  const branchName = branchObj ? branchObj.name : "Succursale Principale";

  const supervisorObj = safeEmployeeList.find((e) => e.id === resolvedEmployee.managerId);
  const supervisorName = supervisorObj ? supervisorObj.name : "Direction RH";

  const isSupervisorOrManager =
    resolvedEmployee.role === "SUPERVISOR" ||
    resolvedEmployee.role === "MANAGER" ||
    resolvedEmployee.role === "OWNER" ||
    resolvedEmployee.role === "SUPER_ADMIN";

  // Filtered Personal Data Sets Strictly Scoped to Resolved Employee
  const myAttendance = (attendanceRecords || []).filter(
    (a) =>
      a.employeeId === resolvedEmployee.id ||
      (a as any).employee_id === resolvedEmployee.id ||
      (resolvedEmployee.email && (a as any).employee_email && (a as any).employee_email.toLowerCase().trim() === resolvedEmployee.email.toLowerCase().trim())
  );

  const myPayroll = (payrollRecords || []).filter(
    (p) =>
      (
        p.employeeId === resolvedEmployee.id ||
        (p as any).employee_id === resolvedEmployee.id ||
        (p as any).employeeId === resolvedEmployee.id ||
        (resolvedEmployee.id && (p as any).user_uid === resolvedEmployee.id) ||
        (resolvedEmployee.email && (p as any).employee_email && (p as any).employee_email.toLowerCase().trim() === resolvedEmployee.email.toLowerCase().trim())
      ) &&
      (
        !p.business_id || 
        !resolvedEmployee.business_id || 
        p.business_id === resolvedEmployee.business_id || 
        p.business_id === (resolvedEmployee as any).businessId ||
        p.business_id === (resolvedEmployee as any).business_id
      ) &&
      ["SEALED", "CALCULATED", "POSTED", "COMPLETED", "VALIDATED", "APPROVED", "PAID", "LOCKED", "DRAFT", "PENDING", "CORRECTED"].includes(p.status || "")
  );

  const myShifts = (shifts || []).filter(
    (s) =>
      s.employeeId === resolvedEmployee.id ||
      (s as any).employee_id === resolvedEmployee.id ||
      (s.employeeIds && s.employeeIds.includes(resolvedEmployee.id)) ||
      (s.departmentId && s.departmentId === resolvedEmployee.departmentId)
  );

  const myLeaves = (localLeaves || []).filter(
    (l) =>
      l.employeeId === resolvedEmployee.id ||
      (l as any).employee_id === resolvedEmployee.id ||
      (resolvedEmployee.email && (l as any).employee_email && (l as any).employee_email.toLowerCase().trim() === resolvedEmployee.email.toLowerCase().trim())
  );

  const myTransactions = (localTransactions || []).filter(
    (t) =>
      t.employeeId === resolvedEmployee.id ||
      (t as any).employee_id === resolvedEmployee.id ||
      (t as any).createdBy === resolvedEmployee.id ||
      (t as any).created_by === resolvedEmployee.id ||
      (resolvedEmployee.email && (t as any).createdBy && (t as any).createdBy.toLowerCase().trim() === resolvedEmployee.email.toLowerCase().trim()) ||
      (resolvedEmployee.email && (t as any).created_by && (t as any).created_by.toLowerCase().trim() === resolvedEmployee.email.toLowerCase().trim()) ||
      (resolvedEmployee.email && (t as any).employee_email && (t as any).employee_email.toLowerCase().trim() === resolvedEmployee.email.toLowerCase().trim()) ||
      (t as any).userId === resolvedEmployee.id
  );

  // Dynamic Scorecard & KPI Projections via AnalyticsEngine SSOT
  const currentDate = new Date();
  const currentYear = currentDate.getFullYear();
  const currentMonthIdx = currentDate.getMonth();
  const currentYearStr = String(currentYear);
  const currentMonthNum = String(currentMonthIdx + 1).padStart(2, "0");
  const currentMonthPrefix = `${currentYearStr}-${currentMonthNum}`;
  const currentMonthLabel = currentDate.toLocaleDateString("fr-FR", { month: "long", year: "numeric" }).toUpperCase();
  const currentDayLabel = currentDate.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });

  const pad2 = (n: number) => String(n).padStart(2, "0");
  const monthStartDate = `${currentYearStr}-${currentMonthNum}-01`;
  const lastDayOfMonth = new Date(currentYear, currentMonthIdx + 1, 0).getDate();
  const monthEndDate = `${currentYearStr}-${currentMonthNum}-${pad2(lastDayOfMonth)}`;

  const currentMonthAttendance = myAttendance.filter((a) => a.date && a.date.startsWith(currentMonthPrefix));
  let evalStartDate = monthStartDate;
  let evalEndDate = monthEndDate;
  if (currentMonthAttendance.length === 0 && myAttendance.length > 0) {
    const validDates = myAttendance
      .map((a) => (a.date ? String(a.date).split("T")[0] : ""))
      .filter(Boolean)
      .sort();
    if (validDates.length > 0) {
      const [yStr, mStr] = validDates[validDates.length - 1].split("-");
      const yNum = parseInt(yStr, 10);
      const mNum = parseInt(mStr, 10);
      if (!isNaN(yNum) && !isNaN(mNum)) {
        const ld = new Date(yNum, mNum, 0).getDate();
        evalStartDate = `${yStr}-${mStr}-01`;
        evalEndDate = `${yStr}-${mStr}-${pad2(ld)}`;
      }
    }
  }

  const effectiveSettings = businessSettings || (identity?.business as any)?.settings;

  const empSnapshot = useMemo(() => {
    const contractsForSnapshot = activeContract
      ? [activeContract, ...(employeeContracts || []).filter((c) => c.id !== activeContract.id)]
      : employeeContracts || [];
    return AnalyticsEngine.generateSnapshot({
      period: "CUSTOM",
      customRange: { startDate: evalStartDate, endDate: evalEndDate },
      employees: [resolvedEmployee],
      transactions: myTransactions,
      attendanceLogs: myAttendance,
      payrollRecords: myPayroll,
      branches,
      departments,
      contracts: contractsForSnapshot,
      businessId: resolvedEmployee.business_id || identity?.business?.id || "BIZ_MAIN",
      language: language as "fr" | "ht" | "en",
      businessSettings: effectiveSettings,
    });
  }, [
    evalStartDate,
    evalEndDate,
    resolvedEmployee,
    myTransactions,
    myAttendance,
    myPayroll,
    branches,
    departments,
    activeContract,
    employeeContracts,
    identity?.business?.id,
    language,
    effectiveSettings,
  ]);

  const ssotScorecard = empSnapshot.employeeScorecards[0];

  const computedScorecard = {
    attendanceConsistencyScore: ssotScorecard ? ssotScorecard.attendanceConsistencyScore : null,
    latenessScore: ssotScorecard ? ssotScorecard.latenessScore : 0,
    totalHours: ssotScorecard ? ssotScorecard.totalHours : 0,
    commissions: ssotScorecard ? ssotScorecard.commissions : 0,
    underperformanceSignal: ssotScorecard ? ssotScorecard.underperformanceSignal : false,
    currentMonthLabel,
    currentDayLabel,
  };

  // Today's Clock State
  const nowForState = new Date();
  const todayStr = getDeviceLocalDate(nowForState);
  const todayRecord = myAttendance.find((a) => a.date === todayStr);
  const isCheckedIn = !!todayRecord && !!todayRecord.checkIn && !todayRecord.checkOut;

  // Handle Clock In / Clock Out via Server-Authoritative Check-In/Check-Out APIs
  const handleClockIn = async () => {
    setIsClockingIn(true);
    try {
      const now = new Date();
      const timeStr = getDeviceLocalTime(now);
      const actorUid = auth?.currentUser?.uid || resolvedEmployee.firebase_uid || resolvedEmployee.id;
      const actorPayload = {
        id: actorUid,
        name: resolvedEmployee.name,
        role: resolvedEmployee.role,
        businessId: resolvedEmployee.business_id,
        branchId: resolvedEmployee.branchId,
        departmentId: resolvedEmployee.departmentId,
        employeeId: resolvedEmployee.id
      };

      if (!todayRecord) {
        const empHoursRes = resolveEmployeeContractualHours(
          resolvedEmployee,
          activeContract,
          effectiveSettings
        );
        const resolvedPlannedHours = empHoursRes.dailyHours ?? 0;

        const session = await AttendanceRepository.checkIn({
          employeeId: resolvedEmployee.id,
          businessId: resolvedEmployee.business_id,
          branchId: resolvedEmployee.branchId || "BRANCH-001",
          method: "MANUAL",
          deviceId: "workspace_web",
          location: "Espace Employé",
          actor: actorPayload,
          deviceDate: todayStr,
          deviceTime: timeStr
        });

        const newRecord: AttendanceRecord = {
          id: session?.sessionId || `ATT-${resolvedEmployee.id}-${todayStr}`,
          employeeId: resolvedEmployee.id,
          employeeName: resolvedEmployee.name,
          business_id: resolvedEmployee.business_id,
          branchId: resolvedEmployee.branchId || "BRANCH-001",
          departmentId: resolvedEmployee.departmentId,
          date: todayStr,
          checkIn: timeStr,
          checkOut: null,
          plannedHours: resolvedPlannedHours,
          realHours: 0,
          variance: 0,
          status: "NORMAL"
        };

        onAddAttendanceSim?.(newRecord);
        toast.success(`Pointage d'entrée enregistré à ${timeStr}`);
      } else if (!todayRecord.checkOut) {
        const activeSessionId = (await AttendanceRepository.getActiveSession(resolvedEmployee.id)) || todayRecord.id;
        const session = await AttendanceRepository.checkOut({
          sessionId: activeSessionId,
          employeeId: resolvedEmployee.id,
          businessId: resolvedEmployee.business_id,
          method: "MANUAL",
          actor: actorPayload,
          deviceId: "workspace_web",
          deviceDate: todayStr,
          deviceTime: timeStr
        });

        const computedRealHours = session?.totalMinutes
          ? Number((session.totalMinutes / 60).toFixed(2))
          : (todayRecord.plannedHours || 0);
        const updatedRecord: AttendanceRecord = {
          ...todayRecord,
          checkOut: timeStr,
          realHours: computedRealHours,
          variance: Number((computedRealHours - (todayRecord.plannedHours || 0)).toFixed(2))
        };

        onAddAttendanceSim?.(updatedRecord);
        toast.success(`Pointage de sortie enregistré à ${timeStr}`);
      }
    } catch (err: any) {
      console.error("Clock in/out error:", err);
      toast.error("Erreur lors du pointage: " + (err.message || "Accès refusé"));
    } finally {
      setIsClockingIn(false);
    }
  };

  const navItems = [
    { id: "dashboard", label: "Mon Dashboard", icon: Home },
    { id: "profile", label: "Mon Profil", icon: User },
    { id: "employment", label: "Mon Emploi", icon: Briefcase },
    { id: "payroll", label: "Ma Paie", icon: DollarSign },
    { id: "sales", label: "Ventes & Finances", icon: TrendingUp },
    { id: "schedule", label: "Mon Planning", icon: Calendar },
    { id: "attendance", label: "Ma Présence", icon: Clock },
    { id: "badge", label: "Mon Badge QR", icon: ShieldCheck },
    { id: "leaves", label: "Mes Congés", icon: CalendarDays },
    { id: "documents", label: "Mes Documents", icon: FileText },
    { id: "notifications", label: "Notifications", icon: Bell },
    { id: "activity", label: "Historique", icon: Activity },
    ...(isSupervisorOrManager
      ? [{ id: "supervisor", label: "Espace Superviseur", icon: Users }]
      : []),
  ];

  return (
    <div className="flex-1 flex flex-col p-4 md:p-6 lg:p-8 space-y-10 font-sans max-w-7xl mx-auto w-full">
      {/* WELCOME BANNER HEADER */}
      <WelcomeBanner
        employee={resolvedEmployee}
        deptName={deptName}
        tw={{
          welcome: "Bonjour",
          bannerSubtitle: "FINOPS ERP - ESPACE EMPLOYE SSOT",
          refRh: "RÉFÉRANCE EMPLOYE",
          affectation: "DEPARTEMENT",
          clockIn: isCheckedIn ? "POINTER SORTIE" : "POINTER ENTREE",
        }}
        onClockIn={handleClockIn}
        isClockingIn={isClockingIn}
        buttonText={isCheckedIn ? "POINTER SORTIE" : "POINTER ENTREE"}
        showClockIn={isSupervisorOrManager}
      />

      {/* SECONDARY NAVIGATION TABS - EMPLOYEE WORKSPACE */}
      <div className="flex items-center gap-2 overflow-x-auto pb-6 scrollbar-none relative z-30" id="employee-workspace-nav">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;

          return (
            <motion.button
              key={item.id}
              whileHover={{ y: -1 }}
              whileTap={{ scale: 0.97 }}
              onClick={() => {
                setActiveTab(item.id as any);
              }}
              className={`
                px-5 py-3 rounded-2xl text-[10px] font-black uppercase tracking-widest transition-all flex items-center gap-3 whitespace-nowrap cursor-pointer shrink-0 border
                ${isActive
                  ? "bg-cyan-500 text-slate-950 border-cyan-400 shadow-xl shadow-cyan-500/30"
                  : "bg-slate-900/50 text-slate-400 hover:text-slate-100 border-slate-800 hover:border-slate-700 hover:bg-slate-800"}
              `}
            >
              <Icon className={`w-4 h-4 ${isActive ? "text-slate-950" : "text-slate-400"}`} />
              {item.label}
            </motion.button>
          );
        })}
      </div>

      {/* TAB CONTENT AREA */}
      <div className="flex-1 min-h-0 relative">
        <AnimatePresence mode="wait">
          {activeTab === "dashboard" ? (
            <motion.div
              key="dashboard"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              transition={{ duration: 0.2 }}
              className="space-y-12"
              id="view-dashboard-tab"
            >
              {/* METRICS SUMMARY */}
              <MetricsCards
                employee={resolvedEmployee}
                contract={activeContract}
                scorecard={computedScorecard}
                tw={{
                  kpiPresenceTitle: "PRÉSENCE",
                }}
              />

              {/* QUICK DASHBOARD GRID */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
                {/* LEFT: TODAY'S STATUS & QUICK ACTIONS */}
                <div className="lg:col-span-7 space-y-10">
                  <section className="space-y-8">
                    <div className="flex items-center justify-between border-b border-slate-900 pb-4">
                      <h3 className="text-sm font-black text-slate-100 uppercase tracking-[0.15em] flex items-center gap-3">
                        <Clock className="w-5 h-5 text-cyan-400" />
                        Statut Quotidien
                      </h3>
                      <span className="text-[10px] font-mono text-cyan-400 bg-cyan-500/10 border border-cyan-500/20 px-3 py-1 rounded-lg uppercase font-bold">
                        {currentDayLabel}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div className="p-4 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                        <span className="text-[10px] font-mono text-slate-400 uppercase tracking-tighter font-bold">État de Pointage</span>
                        <div className="flex items-center gap-2 font-mono font-bold text-sm">
                          {isCheckedIn ? (
                            <span className="text-emerald-400 flex items-center gap-1.5 uppercase">
                              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span> PRÉSENT
                            </span>
                          ) : (
                            <span className="text-amber-400 flex items-center gap-1.5 uppercase">
                              <span className="w-2 h-2 rounded-full bg-amber-400"></span> SORTI
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="p-4 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                        <span className="text-[10px] font-mono text-slate-400 uppercase tracking-tighter font-bold">Superviseur Direct</span>
                        <div className="text-slate-200 font-bold text-xs truncate uppercase font-mono">
                          {supervisorName}
                        </div>
                      </div>

                      <div className="p-4 rounded-xl bg-slate-950/60 border border-slate-900 space-y-1">
                        <span className="text-[10px] font-mono text-slate-400 uppercase tracking-tighter font-bold">Affectation</span>
                        <div className="text-slate-200 font-bold text-xs truncate uppercase font-mono">
                          {branchName}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-3 pt-2">
                      <button
                        onClick={() => setActiveTab("sales")}
                        className="px-4 py-2 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 text-xs font-mono font-bold rounded-xl border border-emerald-500/30 transition cursor-pointer flex items-center gap-2"
                      >
                        <TrendingUp className="w-4 h-4 text-emerald-400" /> Mes Ventes & Finances
                      </button>
                      <button
                        onClick={() => setActiveTab("leaves")}
                        className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-mono font-bold rounded-xl border border-slate-800 transition cursor-pointer flex items-center gap-2"
                      >
                        <CalendarDays className="w-4 h-4 text-cyan-400" /> Demander un Congé
                      </button>
                      <button
                        onClick={() => setActiveTab("payroll")}
                        className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-mono font-bold rounded-xl border border-slate-800 transition cursor-pointer flex items-center gap-2"
                      >
                        <DollarSign className="w-4 h-4 text-emerald-400" /> Bulletins de Paie
                      </button>
                      <button
                        onClick={() => setActiveTab("badge")}
                        className="px-4 py-2 bg-slate-900 hover:bg-slate-850 text-indigo-400 text-xs font-mono font-bold rounded-xl border border-slate-800 transition cursor-pointer flex items-center gap-2"
                      >
                        <ShieldCheck className="w-4 h-4" /> Badge QR
                      </button>
                    </div>
                  </section>

                  {/* UPCOMING SHIFT ALERT */}
                  <div 
                    className="p-8 rounded-[2.5rem] bg-gradient-to-br from-indigo-500/5 to-cyan-500/5 border border-indigo-500/10 flex items-center justify-between gap-6 group hover:border-indigo-500/30 hover:bg-indigo-500/10 transition-all duration-500 cursor-pointer shadow-2xl shadow-indigo-500/5" 
                    onClick={() => setActiveTab("schedule")}
                  >
                    <div className="flex items-center gap-8">
                      <div className="w-16 h-16 rounded-3xl bg-indigo-500/10 flex items-center justify-center border border-indigo-500/20 text-indigo-400 group-hover:scale-110 transition-transform">
                        <Calendar className="w-8 h-8" />
                      </div>
                      <div>
                        <h4 className="text-lg font-black text-slate-100 uppercase tracking-tight">Prochain Shift</h4>
                        <p className="text-xs text-slate-500 font-mono font-bold uppercase tracking-widest mt-1">Horaire Planifié</p>
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-3xl font-black text-indigo-400 tracking-tighter">DEMAIN</div>
                      <div className="text-[11px] text-slate-500 font-mono font-bold tracking-widest uppercase">08:00 — 17:00</div>
                    </div>
                  </div>
                </div>

                {/* RIGHT: BADGE PREVIEW */}
                <div className="lg:col-span-5">
                  <div className="sticky top-8">
                    <InteractiveQrBadge
                      employee={resolvedEmployee}
                      badge={activeBadge}
                      tw={{ activateBadge: "ACTIVER BADGE QR", roleText: "RÔLE" }}
                    />
                  </div>
                </div>
              </div>
            </motion.div>
          ) : (
            <motion.div
              key={activeTab}
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
              transition={{ duration: 0.2 }}
              className="bg-slate-900/40 border border-slate-800 rounded-3xl p-6 md:p-10 shadow-2xl"
            >
              <div className="flex items-center gap-4 mb-10 pb-6 border-b border-slate-800/50">
                <div className="w-12 h-12 rounded-2xl bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center">
                  {(() => {
                    const Icon = navItems.find(n => n.id === activeTab)?.icon || Home;
                    return <Icon className="w-6 h-6 text-cyan-400" />;
                  })()}
                </div>
                <div>
                  <h2 className="text-xl font-black text-slate-100 uppercase tracking-tight">
                    {navItems.find(n => n.id === activeTab)?.label}
                  </h2>
                  <p className="text-[10px] font-mono text-slate-500 uppercase tracking-[0.2em] font-bold">
                    Espace Employé • {resolvedEmployee.name}
                  </p>
                </div>
              </div>

              {activeTab === "profile" && (
                <MyProfileSection
                  employee={resolvedEmployee}
                  deptName={deptName}
                  branchName={branchName}
                  supervisorName={supervisorName}
                  tw={{}}
                />
              )}

              {activeTab === "employment" && (
                <MyEmploymentSection
                  employee={resolvedEmployee}
                  contract={activeContract}
                  employeeContracts={employeeContracts}
                  deptName={deptName}
                  branchName={branchName}
                  tw={{}}
                />
              )}

              {activeTab === "payroll" && (
                <MyPayrollSection
                  employee={resolvedEmployee}
                  payrollRecords={myPayroll}
                  deptName={deptName}
                  branchName={branchName}
                  tw={{}}
                />
              )}

              {activeTab === "sales" && (
                <MySalesAndExpensesSection
                  employee={resolvedEmployee}
                  contract={activeContract}
                  transactions={localTransactions}
                  attendanceRecords={myAttendance}
                  payrollRecords={myPayroll}
                  payrollInputsSnapshots={payrollInputsSnapshots}
                  deptName={deptName}
                  branchName={branchName}
                  onAddTransactionSim={(newTx) => {
                    setLocalTransactions((prev) => [newTx, ...prev]);
                  }}
                  tw={{}}
                />
              )}

              {activeTab === "schedule" && (
                <MyScheduleSection
                  employee={resolvedEmployee}
                  shifts={myShifts}
                  branchName={branchName}
                  deptName={deptName}
                  tw={{}}
                />
              )}

              {activeTab === "attendance" && (
                <MyAttendanceSection
                  employee={resolvedEmployee}
                  attendanceRecords={myAttendance}
                  deptName={deptName}
                  branchName={branchName}
                  tw={{}}
                />
              )}

              {activeTab === "badge" && (
                <MyBadgeSection
                  employee={resolvedEmployee}
                  badge={activeBadge}
                  isLoadingBadge={isLoadingBadge}
                  onBadgeIssued={(issued) => setFetchedBadge(issued)}
                  deptName={deptName}
                  branchName={branchName}
                  tw={{ activateBadge: "ACTIVER BADGE QR", roleText: "RÔLE" }}
                  onRequestLeave={() => setIsLeaveRequestModalOpen(true)}
                />
              )}

              {activeTab === "leaves" && (
                <LeaveWorkflowManager
                  employee={resolvedEmployee}
                  leaves={myLeaves}
                  tw={{
                    requestLeave: "Demander un Congé",
                    cancel: "Annuler",
                    submit: "Soumettre la demande",
                  }}
                  onAddLeaveRequestSim={handleLeaveCreated}
                />
              )}

              {activeTab === "documents" && (
                <MyDocumentsSection
                  employee={resolvedEmployee}
                  employeeContracts={employeeContracts}
                  payrollRecords={myPayroll}
                  deptName={deptName}
                  branchName={branchName}
                  tw={{}}
                />
              )}

              {activeTab === "notifications" && (
                <MyNotificationsSection
                  employee={resolvedEmployee}
                  events={events}
                  tw={{}}
                />
              )}

              {activeTab === "activity" && (
                <MyActivitySection
                  employee={resolvedEmployee}
                  forensicLogs={forensicLogs}
                  tw={{}}
                />
              )}

              {activeTab === "supervisor" && isSupervisorOrManager && (
                <SupervisorWorkspaceSection
                  currentSupervisor={resolvedEmployee}
                  employees={employees}
                  leaves={leaves}
                  attendanceRecords={attendanceRecords}
                  shifts={shifts}
                  departments={departments}
                  branches={branches}
                  tw={{}}
                />
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {typeof document !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {isLeaveRequestModalOpen && (
              <LeaveRequestModal
                isOpen={isLeaveRequestModalOpen}
                employee={resolvedEmployee}
                language={language}
                onClose={() => setIsLeaveRequestModalOpen(false)}
                onAddLeaveRequestSim={handleLeaveCreated}
              />
            )}
          </AnimatePresence>,
          document.body
        )}
    </div>
  );
}

export default MyWorkspace;
