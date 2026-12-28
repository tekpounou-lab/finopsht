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
  PayrollCycle,
  LedgerTransaction,
  OvertimeRequest,
  AbsenceEvent,
  PayrollInputSnapshot,
  SalaryAdvance,
  PayrollBonus,
  PayrollDeduction
} from "../../types";
import type { EffectiveWorkspaceControls, ExpenseClaim } from "../../types/workspace";
import { AttendanceRepository } from "../../repositories/AttendanceRepository";
import { BadgeRepository, type BadgeEffectiveStatus } from "../../repositories/BadgeRepository";
import { auth } from "../../lib/firebase";
import { useOptionalBusinessContext } from "../../contexts/BusinessContext";
import { CommissionEngine } from "../../services/CommissionEngine";
import { getDeviceLocalDate } from "../../lib/attendanceSSOT";
import { formatDateOnlyFR } from "../../domains/attendance/attendanceCalculator";
import { AnalyticsEngine, resolveEmployeeContractualHours } from "../../domains/analytics/services/AnalyticsEngine";
import { safeFetchJson } from "../../utils/safeFetch";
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
  X,
  AlertTriangle,
  RefreshCw
} from "lucide-react";

import { EnterpriseErrorBoundary } from "../../components/ui/ErrorBoundary";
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
import type { AttendanceReadError } from "../../domains/attendance/scopedAttendancePolicy";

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
  attendanceLoading?: boolean;
  attendanceError?: AttendanceReadError | null;
  onRetryAttendance?: () => void;
  scopedTeamLeaves?: LeaveRecord[] | null;
  allowedTeamEmployeeIds?: string[] | null;
  attendanceTimezone?: string | null;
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
  attendanceRules?: any;
  payrollCycles?: PayrollCycle[];
  salaryAdvances?: SalaryAdvance[];
  payrollBonuses?: PayrollBonus[];
  payrollDeductions?: PayrollDeduction[];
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
  business_id: "",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

/**
 * Translates SafeFetchError / HTTP / network errors from GET /api/workspace/context
 * into clear, non-leaking French messages with a safe diagnostic code.
 */
export function classifyWorkspaceContextError(err: any): {
  message: string;
  diagnosticCode: string;
  status?: number;
} {
  const status = typeof err?.status === "number" ? err.status : undefined;
  const rawCode = String(err?.code || "").trim();
  const category = String(err?.category || "").trim();
  const safeCode = /^[A-Z0-9_]+$/i.test(rawCode) ? rawCode.toUpperCase() : "";

  if (status === 401 || safeCode === "UNAUTHENTICATED" || safeCode === "PREVIEW_SESSION_REDIRECT") {
    return {
      status,
      diagnosticCode: safeCode || "HTTP_401",
      message:
        "Votre session a expiré ou n'est plus valide. Veuillez vous reconnecter pour charger votre Espace Employé."
    };
  }

  if (status === 403 || category === "PERMISSION_DENIED" && status === 403) {
    if (safeCode === "TENANT_ISOLATION_VIOLATION" || safeCode === "FORBIDDEN_TENANT_ACCESS") {
      return {
        status,
        diagnosticCode: safeCode,
        message:
          "Accès refusé : votre compte n'est pas autorisé à consulter l'Espace Employé de cette entreprise."
      };
    }
    return {
      status,
      diagnosticCode: safeCode || "HTTP_403",
      message:
        "Accès refusé lors du chargement du contexte Espace Employé. Vérifiez vos permissions ou votre rattachement RH."
    };
  }

  if (status === 404) {
    return {
      status,
      diagnosticCode: safeCode || "HTTP_404",
      message:
        "Le service de contexte Espace Employé est introuvable (404). Vérifiez la version déployée de l'application."
    };
  }

  if (
    safeCode === "FIRESTORE_INDEX_MISSING" ||
    category === "FIRESTORE_INDEX_MISSING"
  ) {
    return {
      status,
      diagnosticCode: "FIRESTORE_INDEX_MISSING",
      message:
        "Impossible de charger le contexte de votre Espace Employé : un index de base de données est manquant ou en cours de déploiement [FIRESTORE_INDEX_MISSING]."
    };
  }

  if (
    status === 503 ||
    err?.isPreviewProxy503 ||
    safeCode === "PREVIEW_PROXY_503" ||
    category === "CREDENTIALS_UNAVAILABLE" ||
    category === "WIF_FAILURE" ||
    category === "FIREBASE_ADMIN_INIT_ERROR" ||
    category === "PERMISSION_DENIED" ||
    category === "RESOURCE_EXHAUSTED"
  ) {
    const codeLabel = safeCode || category || "HTTP_503";
    return {
      status,
      diagnosticCode: codeLabel,
      message: `Le service backend Espace Employé est temporairement indisponible [${codeLabel}]. Réessayez dans quelques instants.`
    };
  }

  if (status === 500 || status === 502 || status === 504) {
    const codeLabel = safeCode || `HTTP_${status}`;
    return {
      status,
      diagnosticCode: codeLabel,
      message: `Erreur serveur lors du chargement du contexte Espace Employé [${codeLabel}]. Réessayez dans quelques instants.`
    };
  }

  if (
    safeCode === "NETWORK_TIMEOUT" ||
    safeCode === "NETWORK_UNAVAILABLE" ||
    category === "NETWORK_ERROR"
  ) {
    const codeLabel = safeCode || "NETWORK_UNAVAILABLE";
    return {
      status,
      diagnosticCode: codeLabel,
      message: `Connexion au serveur impossible pour charger votre Espace Employé [${codeLabel}]. Vérifiez votre connexion puis réessayez.`
    };
  }

  const fallbackCode = safeCode || (status ? `HTTP_${status}` : "UNKNOWN_ERROR");
  return {
    status,
    diagnosticCode: fallbackCode,
    message: `Impossible de charger le contexte opérationnel de votre Espace Employé [${fallbackCode}]. Réessayez dans quelques instants.`
  };
}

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
  attendanceLoading = false,
  attendanceError = null,
  onRetryAttendance,
  scopedTeamLeaves = null,
  allowedTeamEmployeeIds = null,
  attendanceTimezone = null,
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
  attendanceRules,
  payrollCycles = [],
  salaryAdvances = [],
  payrollBonuses = [],
  payrollDeductions = [],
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
  const [sessionTransactions, setSessionTransactions] = useState<LedgerTransaction[]>([]);
  const [liveEmployeeTransactions, setLiveEmployeeTransactions] = useState<LedgerTransaction[]>([]);
  const [workspaceExpenseClaims, setWorkspaceExpenseClaims] = useState<ExpenseClaim[]>([]);
  const [workspaceControls, setWorkspaceControls] = useState<EffectiveWorkspaceControls | undefined>(undefined);
  const [workspaceTaxPolicy, setWorkspaceTaxPolicy] = useState<Record<string, any> | undefined>(undefined);
  const [workspaceTaxHistory, setWorkspaceTaxHistory] = useState<Record<string, any>[]>([]);
  const [optimisticAttendance, setOptimisticAttendance] = useState<AttendanceRecord[]>([]);
  const [localLeaves, setLocalLeaves] = useState<LeaveRecord[]>(leaves);
  const [fetchedBadge, setFetchedBadge] = useState<EmployeeBadge | undefined>(undefined);
  const [latestBadgeRecord, setLatestBadgeRecord] = useState<EmployeeBadge | undefined>(undefined);
  const [badgeEffectiveStatus, setBadgeEffectiveStatus] = useState<BadgeEffectiveStatus | undefined>(undefined);
  const [isLoadingBadge, setIsLoadingBadge] = useState(false);
  const [workspaceContextLoading, setWorkspaceContextLoading] = useState(false);
  const [workspaceContextError, setWorkspaceContextError] = useState<string | null>(null);
  const workspaceContextRequestIdRef = React.useRef(0);

  const optionalBusinessCtx = useOptionalBusinessContext();

  // Prune optimistic attendance records once authoritative prop records reflect them
  React.useEffect(() => {
    const authoritative = attendanceRecords || [];
    if (authoritative.length === 0) return;
    setOptimisticAttendance((prev) =>
      prev.filter((opt) => {
        const match = authoritative.find(
          (a) => a.id === opt.id || (a.date && opt.date && a.date === opt.date && a.employeeId === opt.employeeId)
        );
        if (!match) return true;
        if (opt.checkOut && !match.checkOut) return true;
        return false;
      })
    );
  }, [attendanceRecords]);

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

  // Single Source of Truth Identity Resolution (detects missing canonical employee record)
  const { resolvedEmployee, isMissingEmployeeRecord } = useMemo<{
    resolvedEmployee: Employee;
    isMissingEmployeeRecord: boolean;
  }>(() => {
    const curUid = identity?.user_uid;
    const curEmail = identity?.email?.toLowerCase().trim();
    const identityEmpId = identity?.employee?.id;

    // A. Priority 1: Check if identity snapshot has a resolved canonical employee record
    if (identity?.employee && identity.employee.id && identity.employee.id !== "emp_owner_self" && identity.employee.id !== "emp_default") {
      const matchInList = safeEmployeeList.find(
        (e) =>
          e.id === identity.employee?.id ||
          (e as any).employee_id === identity.employee?.id ||
          (e.firebase_uid && identity.employee?.firebase_uid && e.firebase_uid === identity.employee.firebase_uid) ||
          (e.email && identity.employee?.email && e.email.toLowerCase().trim() === identity.employee.email.toLowerCase().trim())
      );
      if (matchInList) return { resolvedEmployee: matchInList, isMissingEmployeeRecord: false };
      if (
        employee &&
        (employee.id === identity.employee.id ||
          (employee as any).employee_id === identity.employee.id ||
          (employee.firebase_uid && identity.employee?.firebase_uid && employee.firebase_uid === identity.employee.firebase_uid) ||
          (employee.email && identity.employee?.email && employee.email.toLowerCase().trim() === identity.employee.email.toLowerCase().trim()))
      ) {
        return { resolvedEmployee: employee, isMissingEmployeeRecord: false };
      }
      return { resolvedEmployee: identity.employee, isMissingEmployeeRecord: false };
    }

    // B. Priority 2: Match logged-in user in safeEmployeeList by user_uid, firebase_uid, employee_id, or email
    if (curUid || curEmail || identityEmpId) {
      const matched = safeEmployeeList.find(
        (e) =>
          (curUid && (e.firebase_uid === curUid || e.id === curUid)) ||
          (identityEmpId && (e.id === identityEmpId || (e as any).employee_id === identityEmpId)) ||
          (curEmail && e.email && e.email.toLowerCase().trim() === curEmail)
      );
      if (matched) return { resolvedEmployee: matched, isMissingEmployeeRecord: false };
    }

    // C. Priority 3: Explicitly passed employee prop matching current user (or non-placeholder in unit tests)
    if (
      employee &&
      employee.id &&
      employee.id !== "emp_default" &&
      employee.id !== "emp_owner_self" &&
      ((curUid && (employee.firebase_uid === curUid || employee.id === curUid)) ||
        (curEmail && employee.email && employee.email.toLowerCase().trim() === curEmail) ||
        (!curUid && !curEmail) ||
        !safeEmployeeList.length)
    ) {
      return { resolvedEmployee: employee, isMissingEmployeeRecord: false };
    }

    // D. Unlinked account fallback (read-only notice; never fabricate fake "emp_owner_self" ID for writes)
    const fallbackBizId =
      identity?.business?.id ||
      optionalBusinessCtx?.currentBusiness?.id ||
      employee?.business_id ||
      "";
    return {
      isMissingEmployeeRecord: true,
      resolvedEmployee: {
        id: identityEmpId || curUid || "",
        name: identity?.displayName || identity?.userProfile?.name || curEmail?.split("@")[0] || employee?.name || "Utilisateur non rattaché",
        email: curEmail || employee?.email || "",
        role: (identity?.role || employee?.role || "EMPLOYEE") as Role,
        position: "Compte non rattaché à une fiche RH",
        departmentId: employee?.departmentId || "",
        branchId: employee?.branchId || "",
        hireDate: employee?.hireDate || "",
        status: "ACTIVE",
        isActive: true,
        baseSalary: employee?.baseSalary || 0,
        paymentModel: employee?.paymentModel || "FIXED",
        payRegime: employee?.payRegime,
        contractType: employee?.contractType,
        commissionRate: employee?.commissionRate,
        business_id: fallbackBizId,
        firebase_uid: curUid || employee?.firebase_uid,
        createdAt: employee?.createdAt || "",
        updatedAt: employee?.updatedAt || "",
      },
    };
  }, [identity, optionalBusinessCtx?.currentBusiness?.id, safeEmployeeList, employee]);

  // Authenticated backend fetch for employee-scoped ledger transactions, expense claims, workspace controls, and tax policy
  const refreshWorkspaceContext = React.useCallback(async () => {
    if (!auth?.currentUser || !resolvedEmployee) return;
    const bizId =
      resolvedEmployee.business_id ||
      (resolvedEmployee as any).businessId ||
      identity?.business?.id ||
      optionalBusinessCtx?.currentBusiness?.id ||
      "";
    if (!bizId || bizId === "undefined" || bizId === "null") return;

    const reqId = ++workspaceContextRequestIdRef.current;
    setWorkspaceContextLoading(true);
    setWorkspaceContextError(null);
    try {
      const ctxRes = await safeFetchJson<{
        controls?: EffectiveWorkspaceControls;
        transactions?: LedgerTransaction[];
        expenseClaims?: ExpenseClaim[];
        payrollTaxPolicy?: Record<string, any>;
        payrollTaxHistory?: Record<string, any>[];
      }>(`/api/workspace/context?businessId=${encodeURIComponent(bizId)}`);
      if (reqId !== workspaceContextRequestIdRef.current) return;
      if (Array.isArray(ctxRes?.transactions)) {
        setLiveEmployeeTransactions(ctxRes.transactions);
      }
      if (Array.isArray(ctxRes?.expenseClaims)) {
        setWorkspaceExpenseClaims(ctxRes.expenseClaims);
      }
      if (ctxRes?.controls) {
        setWorkspaceControls(ctxRes.controls);
      }
      if (ctxRes?.payrollTaxPolicy) {
        setWorkspaceTaxPolicy(ctxRes.payrollTaxPolicy);
      }
      if (Array.isArray(ctxRes?.payrollTaxHistory)) {
        setWorkspaceTaxHistory(ctxRes.payrollTaxHistory);
      }
    } catch (err: any) {
      if (reqId !== workspaceContextRequestIdRef.current) return;
      const classified = classifyWorkspaceContextError(err);
      setWorkspaceContextError(classified.message);
      console.warn("[MyWorkspace] Backend workspace context fetch failed", {
        status: classified.status ?? "NETWORK_OR_UNKNOWN",
        code: classified.diagnosticCode,
        category: typeof err?.category === "string" ? err.category : undefined
      });
    } finally {
      if (reqId === workspaceContextRequestIdRef.current) {
        setWorkspaceContextLoading(false);
      }
    }
  }, [resolvedEmployee, identity?.business?.id, optionalBusinessCtx?.currentBusiness?.id]);

  React.useEffect(() => {
    refreshWorkspaceContext();
  }, [refreshWorkspaceContext]);

  const combinedTransactions = useMemo(() => {
    const map = new Map<string, LedgerTransaction>();
    liveEmployeeTransactions.forEach((t) => {
      if (t?.id) map.set(t.id, t);
    });
    (transactions || []).forEach((t) => {
      if (t?.id) map.set(t.id, t);
    });
    sessionTransactions.forEach((t) => {
      if (t?.id) map.set(t.id, t);
    });
    return Array.from(map.values());
  }, [liveEmployeeTransactions, transactions, sessionTransactions]);

  const combinedAttendance = useMemo(() => {
    const map = new Map<string, AttendanceRecord>();
    (attendanceRecords || []).forEach((a) => {
      if (!a?.id) return;
      map.set(a.id, a);
    });
    optimisticAttendance.forEach((opt) => {
      if (!opt?.id) return;
      const existing = map.get(opt.id);
      if (!existing || (opt.checkOut && !existing.checkOut)) {
        map.set(opt.id, opt);
      }
    });
    return Array.from(map.values());
  }, [attendanceRecords, optimisticAttendance]);

  // Audit Log (sanitized — no PII email/secrets)
  React.useEffect(() => {
    console.debug(
      `[MyWorkspace] Loading workspace data for employeeId: ${resolvedEmployee.id}, businessId: ${resolvedEmployee.business_id}, role: ${resolvedEmployee.role}`
    );
  }, [resolvedEmployee.id, resolvedEmployee.business_id, resolvedEmployee.role]);

  // Single Source of Truth Badge Resolution — strictly ACTIVE and non-expired, with explicit status distinction
  const isStrictActiveBadge = (b: any): boolean => {
    if (!b) return false;
    if (String(b.status || "").trim().toUpperCase() !== "ACTIVE") return false;
    if (b.expiresAt) {
      const ts = new Date(b.expiresAt).getTime();
      if (Number.isFinite(ts) && ts < Date.now()) return false;
    }
    return Boolean(b.signature && b.qrPayload);
  };

  const propMatchingBadges = useMemo(() => {
    const list: EmployeeBadge[] = [];
    if (badge) list.push(badge);
    (employeeBadges || []).forEach((b) => {
      if (
        b.id === resolvedEmployee.badgeId ||
        b.employeeId === resolvedEmployee.id ||
        (b as any).employee_id === resolvedEmployee.id ||
        (resolvedEmployee.firebase_uid && b.employeeId === resolvedEmployee.firebase_uid) ||
        (resolvedEmployee.email &&
          (b as any).email &&
          (b as any).email.toLowerCase().trim() === resolvedEmployee.email.toLowerCase().trim())
      ) {
        if (!list.some((existing) => existing.id === b.id)) list.push(b);
      }
    });
    return list;
  }, [badge, employeeBadges, resolvedEmployee.badgeId, resolvedEmployee.id, resolvedEmployee.firebase_uid, resolvedEmployee.email]);

  const propActiveBadge = propMatchingBadges.find((b) => isStrictActiveBadge(b));
  const propLatestBadge = propMatchingBadges[0];

  React.useEffect(() => {
    if (propActiveBadge) {
      setIsLoadingBadge(false);
      setBadgeEffectiveStatus("ACTIVE");
      setLatestBadgeRecord(propActiveBadge);
      return;
    }
    if (
      isMissingEmployeeRecord ||
      !resolvedEmployee?.id ||
      !resolvedEmployee?.business_id ||
      resolvedEmployee.id === "emp_default"
    ) {
      setBadgeEffectiveStatus("NONE");
      setIsLoadingBadge(false);
      return;
    }

    let cancelled = false;
    setIsLoadingBadge(true);
    BadgeRepository.getBadgeStatusByEmployee(resolvedEmployee.id, resolvedEmployee.business_id)
      .then((res) => {
        if (cancelled) return;
        if (res.badge && isStrictActiveBadge(res.badge)) {
          setFetchedBadge(res.badge);
        } else {
          setFetchedBadge(undefined);
        }
        setLatestBadgeRecord(res.latestBadge || res.badge || undefined);
        setBadgeEffectiveStatus(res.effectiveStatus);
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
  }, [propActiveBadge, isMissingEmployeeRecord, resolvedEmployee?.id, resolvedEmployee?.business_id]);

  const activeBadge = propActiveBadge || (isStrictActiveBadge(fetchedBadge) ? fetchedBadge : undefined);
  const resolvedLatestBadge = activeBadge || latestBadgeRecord || propLatestBadge;
  const resolvedBadgeStatus: BadgeEffectiveStatus = activeBadge
    ? "ACTIVE"
    : badgeEffectiveStatus ||
      (resolvedLatestBadge
        ? (String(resolvedLatestBadge.status || "").toUpperCase() === "REVOKED"
            ? "REVOKED"
            : resolvedLatestBadge.expiresAt && new Date(resolvedLatestBadge.expiresAt).getTime() < Date.now()
              ? "EXPIRED"
              : String(resolvedLatestBadge.status || "").toUpperCase() === "PENDING"
                ? "PENDING"
                : "NONE")
        : "NONE");

  const resolvedEmployeeIdSet = useMemo(() => {
    return new Set(
      [
        resolvedEmployee.id,
        (resolvedEmployee as any).employee_id,
        resolvedEmployee.firebase_uid,
        (resolvedEmployee as any).uid,
        (resolvedEmployee as any).user_uid,
        (resolvedEmployee as any).userId,
      ]
        .filter(Boolean)
        .map(String)
    );
  }, [resolvedEmployee]);

  const resolvedEmployeeEmail = useMemo(
    () => (resolvedEmployee.email || "").toLowerCase().trim(),
    [resolvedEmployee.email]
  );

  // Single Source of Truth Contract Resolution (prefer active, most recently updated/generated)
  const activeContract = useMemo(() => {
    const matching = (employeeContracts || []).filter((c) => {
      if (!c) return false;
      const cIds = [c.employeeId, (c as any).employee_id, (c as any).firebase_uid, (c as any).uid]
        .filter(Boolean)
        .map(String);
      if (cIds.some((id) => resolvedEmployeeIdSet.has(id))) return true;
      const cEmail = ((c as any).employee_email || (c as any).email || "").toLowerCase().trim();
      return Boolean(cEmail && resolvedEmployeeEmail && cEmail === resolvedEmployeeEmail);
    });

    const pool = [...matching];
    if (contract && !pool.some((c) => c.id === contract.id)) {
      pool.unshift(contract);
    }
    if (pool.length === 0) return contract;

    const getContractTs = (c: any) =>
      Date.parse(c?.updatedAt || c?.updated_at || c?.generatedAt || c?.createdAt || "") || 0;

    return pool
      .slice()
      .sort((a: any, b: any) => {
        const aActive = String(a?.status || "active").toLowerCase() !== "terminated" ? 1 : 0;
        const bActive = String(b?.status || "active").toLowerCase() !== "terminated" ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        const diff = getContractTs(b) - getContractTs(a);
        if (diff !== 0) return diff;
        if (contract && a.id === contract.id) return -1;
        if (contract && b.id === contract.id) return 1;
        return 0;
      })[0];
  }, [contract, employeeContracts, resolvedEmployeeIdSet, resolvedEmployeeEmail]);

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
  const myAttendance = useMemo(
    () =>
      combinedAttendance.filter((a) => {
        const attIds = [
          a.employeeId,
          (a as any).employee_id,
          (a as any).employeeUid,
          (a as any).employee_uid,
          (a as any).userId,
        ]
          .filter(Boolean)
          .map(String);
        if (attIds.some((id) => resolvedEmployeeIdSet.has(id))) return true;
        const aEmail = ((a as any).employee_email || (a as any).email || "").toLowerCase().trim();
        return Boolean(aEmail && resolvedEmployeeEmail && aEmail === resolvedEmployeeEmail);
      }),
    [combinedAttendance, resolvedEmployeeIdSet, resolvedEmployeeEmail]
  );

  const myPayroll = useMemo(
    () =>
      (payrollRecords || []).filter((p) => {
        const pIds = [p.employeeId, (p as any).employee_id, (p as any).user_uid, (p as any).firebase_uid]
          .filter(Boolean)
          .map(String);
        const matchesEmp =
          pIds.some((id) => resolvedEmployeeIdSet.has(id)) ||
          Boolean(
            resolvedEmployeeEmail &&
              (p as any).employee_email &&
              String((p as any).employee_email).toLowerCase().trim() === resolvedEmployeeEmail
          );
        const matchesBiz =
          !p.business_id ||
          !resolvedEmployee.business_id ||
          p.business_id === resolvedEmployee.business_id ||
          p.business_id === (resolvedEmployee as any).businessId;
        const validStatus = [
          "SEALED",
          "CALCULATED",
          "POSTED",
          "COMPLETED",
          "VALIDATED",
          "APPROVED",
          "PAID",
          "LOCKED",
          "DRAFT",
          "PENDING",
          "CORRECTED",
        ].includes(p.status || "");
        return matchesEmp && matchesBiz && validStatus;
      }),
    [payrollRecords, resolvedEmployeeIdSet, resolvedEmployeeEmail, resolvedEmployee.business_id, (resolvedEmployee as any).businessId]
  );

  const myShifts = (shifts || []).filter(
    (s) =>
      resolvedEmployeeIdSet.has(String(s.employeeId || "")) ||
      resolvedEmployeeIdSet.has(String((s as any).employee_id || "")) ||
      (s.employeeIds && s.employeeIds.some((id: string) => resolvedEmployeeIdSet.has(String(id)))) ||
      (s.departmentId && s.departmentId === resolvedEmployee.departmentId)
  );

  const myLeaves = (localLeaves || []).filter((l) => {
    const lIds = [l.employeeId, (l as any).employee_id].filter(Boolean).map(String);
    if (lIds.some((id) => resolvedEmployeeIdSet.has(id))) return true;
    const lEmail = ((l as any).employee_email || "").toLowerCase().trim();
    return Boolean(lEmail && resolvedEmployeeEmail && lEmail === resolvedEmployeeEmail);
  });

  const myTransactions = useMemo(
    () =>
      combinedTransactions.filter((t) => {
        const txIds = [
          t.employeeId,
          (t as any).employee_id,
          (t as any).createdBy,
          (t as any).created_by,
          (t as any).userId,
        ]
          .filter(Boolean)
          .map(String);
        if (txIds.some((id) => resolvedEmployeeIdSet.has(id))) return true;
        if (!resolvedEmployeeEmail) return false;
        const txEmails = [(t as any).createdBy, (t as any).created_by, (t as any).employee_email, (t as any).employeeEmail]
          .filter(Boolean)
          .map((v: any) => String(v).toLowerCase().trim());
        return txEmails.includes(resolvedEmployeeEmail);
      }),
    [combinedTransactions, resolvedEmployeeIdSet, resolvedEmployeeEmail]
  );

  // Dynamic Scorecard & KPI Projections via AnalyticsEngine SSOT
  const nowForPeriod = new Date();
  const todayStr = getDeviceLocalDate(nowForPeriod);
  const [curYNum, curMNum, curDNum] = todayStr.split("-").map((n) => parseInt(n, 10));
  const currentYear = Number.isFinite(curYNum) ? curYNum : nowForPeriod.getFullYear();
  const currentMonthIdx = Number.isFinite(curMNum) ? curMNum - 1 : nowForPeriod.getMonth();
  const currentDayNum = Number.isFinite(curDNum) ? curDNum : nowForPeriod.getDate();

  const pad2 = (n: number) => String(n).padStart(2, "0");
  const currentYearStr = String(currentYear);
  const currentMonthNum = pad2(currentMonthIdx + 1);
  const currentMonthPrefix = `${currentYearStr}-${currentMonthNum}`;
  const currentDayLabel = new Date(currentYear, currentMonthIdx, currentDayNum).toLocaleDateString("fr-FR", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });

  const monthStartDate = `${currentYearStr}-${currentMonthNum}-01`;
  const lastDayOfMonth = new Date(currentYear, currentMonthIdx + 1, 0).getDate();
  const monthEndDate = `${currentYearStr}-${currentMonthNum}-${pad2(lastDayOfMonth)}`;

  // MTD evaluation strictly bounded to today for the current month (never penalizes future working days or silently displays a prior month)
  const evalStartDate = monthStartDate;
  const evalEndDate = monthEndDate > todayStr ? todayStr : monthEndDate;
  const evaluatedMonthLabel = new Date(currentYear, currentMonthIdx, 1)
    .toLocaleDateString("fr-FR", { month: "long", year: "numeric" })
    .toUpperCase();

  const effectiveAttendanceRules = attendanceRules || optionalBusinessCtx?.attendanceRules;
  const effectiveSettings = useMemo(() => {
    const merged: Record<string, any> = {
      ...((identity?.business as any)?.settings || {}),
      ...((optionalBusinessCtx?.business as any)?.settings || {}),
      ...(optionalBusinessCtx?.settings || {}),
      ...(optionalBusinessCtx?.businessSettings || {}),
      ...(businessSettings || {}),
    };
    if (effectiveAttendanceRules) {
      merged.attendanceRules = merged.attendanceRules || effectiveAttendanceRules;
      if (merged.standardHoursPerDay === undefined && effectiveAttendanceRules.standardHoursPerDay !== undefined) {
        merged.standardHoursPerDay = effectiveAttendanceRules.standardHoursPerDay;
      }
      if (merged.workingDays === undefined && effectiveAttendanceRules.workingDays !== undefined) {
        merged.workingDays = effectiveAttendanceRules.workingDays;
      }
      if (merged.holidays === undefined && effectiveAttendanceRules.holidays !== undefined) {
        merged.holidays = effectiveAttendanceRules.holidays;
      }
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
  }, [
    identity?.business,
    optionalBusinessCtx?.business,
    optionalBusinessCtx?.settings,
    optionalBusinessCtx?.businessSettings,
    businessSettings,
    effectiveAttendanceRules,
  ]);

  const effectivePayrollCycles = useMemo(
    () => (payrollCycles && payrollCycles.length > 0 ? payrollCycles : optionalBusinessCtx?.payrollCycles || []),
    [payrollCycles, optionalBusinessCtx?.payrollCycles]
  );

  const { snapshot: empSnapshot, error: scorecardError } = useMemo(() => {
    try {
      const contractsForSnapshot = activeContract
        ? [activeContract, ...(employeeContracts || []).filter((c) => c.id !== activeContract.id)]
        : employeeContracts || [];
      const snapshot = AnalyticsEngine.generateSnapshot({
        period: "CUSTOM",
        customRange: { startDate: evalStartDate, endDate: evalEndDate },
        employees: [resolvedEmployee],
        transactions: myTransactions,
        attendanceLogs: myAttendance,
        payrollRecords: myPayroll,
        payrollCycles: effectivePayrollCycles,
        branches,
        departments,
        contracts: contractsForSnapshot,
        businessId:
          resolvedEmployee.business_id ||
          identity?.business?.id ||
          optionalBusinessCtx?.currentBusiness?.id ||
          "",
        language: language as "fr" | "ht" | "en",
        businessSettings: effectiveSettings,
        includeNonOperationalForPersonalScorecard: true,
      });
      return { snapshot, error: null as string | null };
    } catch (err: any) {
      console.error("[MyWorkspace] Scorecard snapshot computation failed:", err?.message || "Unknown error");
      return {
        snapshot: null,
        error: "Le calcul des indicateurs de performance a rencontré une anomalie. Les autres sections restent disponibles.",
      };
    }
  }, [
    evalStartDate,
    evalEndDate,
    resolvedEmployee,
    myTransactions,
    myAttendance,
    myPayroll,
    effectivePayrollCycles,
    branches,
    departments,
    activeContract,
    employeeContracts,
    identity?.business?.id,
    optionalBusinessCtx?.currentBusiness?.id,
    language,
    effectiveSettings,
  ]);

  const ssotScorecard = empSnapshot?.employeeScorecards?.[0];

  // Combine payroll-recorded commissions with live unclosed commissions in evaluated period (zero double-counting)
  const totalCommissionsEarned = useMemo(() => {
    const payrollCommissions = ssotScorecard ? ssotScorecard.commissions : 0;
    const finalizedPayrolls = myPayroll.filter((p) => {
      const st = String(p.status || "").toUpperCase();
      return (
        ["SEALED", "POSTED", "COMPLETED", "VALIDATED", "APPROVED", "PAID", "LOCKED", "CALCULATED"].includes(st) ||
        Number((p as any).commissions || (p as any).commissionsHtg || (p as any).commissions_cents || 0) > 0
      );
    });

    const isTxCoveredByPayroll = (tx: LedgerTransaction): boolean => {
      const txStatus = String(tx.status || "").toUpperCase();
      if (
        txStatus === "LOCKED" ||
        txStatus === "PAID" ||
        txStatus === "CLOSED" ||
        (tx as any).isLocked === true ||
        (tx as any).payroll_synced === true ||
        (tx as any).is_closed === true
      ) {
        return true;
      }
      const rawDate = tx.date || (tx as any).transactionDate || (tx as any).createdAt;
      if (!rawDate) return false;
      const tDateStr = String(rawDate).substring(0, 10);

      for (const p of finalizedPayrolls) {
        const cycle = effectivePayrollCycles.find((c) => c.id === (p.cycleId || (p as any).payroll_cycle_id));
        const pStart = (p as any).period_start || (p as any).periodStart || cycle?.startDate;
        const pEnd = (p as any).period_end || (p as any).periodEnd || cycle?.endDate;
        if (pStart && pEnd) {
          const s = String(pStart).substring(0, 10);
          const e = String(pEnd).substring(0, 10);
          if (tDateStr >= s && tDateStr <= e) return true;
        }
      }
      return false;
    };

    const unclosedLiveCommissions = myTransactions
      .filter((t) => {
        if (!t) return false;
        const txType = String(t.type || "").toUpperCase();
        const txStatus = String(t.status || "").toUpperCase();
        if (txType !== "INCOME") return false;
        if (
          txStatus === "REVERSED" ||
          txStatus === "CANCELLED" ||
          txStatus === "CANCELED" ||
          txStatus === "VOID" ||
          txStatus === "PENDING" ||
          txStatus === "REJECTED" ||
          txStatus === "DRAFT"
        ) {
          return false;
        }
        const rawDate = t.date || (t as any).transactionDate || (t as any).createdAt;
        const txDate = rawDate ? String(rawDate).substring(0, 10) : "";
        if (txDate && (txDate < monthStartDate || txDate > monthEndDate)) return false;
        return !isTxCoveredByPayroll(t);
      })
      .reduce((sum, t) => {
        const rawDate = t.date || (t as any).transactionDate || (t as any).createdAt;
        const txDate = rawDate ? String(rawDate).substring(0, 10) : undefined;
        const rate = CommissionEngine.resolveCommissionRate(resolvedEmployee, activeContract, txDate) ?? 0;
        const txAmount =
          typeof t.amount === "number" && !isNaN(t.amount)
            ? Math.abs(t.amount)
            : (t as any).amount_cents
              ? Math.abs(Number((t as any).amount_cents)) / 100
              : 0;
        const comm =
          (t as any).commission !== undefined && (t as any).commission !== null
            ? Number((t as any).commission) || 0
            : rate > 0 && txAmount > 0
              ? txAmount * rate
              : 0;
        return sum + comm;
      }, 0);

    return Number((payrollCommissions + unclosedLiveCommissions).toFixed(2));
  }, [ssotScorecard, myPayroll, myTransactions, effectivePayrollCycles, monthStartDate, monthEndDate, resolvedEmployee, activeContract]);

  const resolvedCurrency =
    (activeContract as any)?.currency ||
    (resolvedEmployee as any)?.currency ||
    (identity?.business as any)?.currency ||
    (optionalBusinessCtx?.business as any)?.currency ||
    "HTG";

  const computedScorecard = {
    attendanceConsistencyScore: ssotScorecard ? ssotScorecard.attendanceConsistencyScore : null,
    latenessScore: ssotScorecard ? ssotScorecard.latenessScore : 0,
    totalHours: ssotScorecard ? ssotScorecard.totalHours : 0,
    commissions: totalCommissionsEarned,
    underperformanceSignal: ssotScorecard ? ssotScorecard.underperformanceSignal : false,
    currentMonthLabel: evaluatedMonthLabel,
    currentDayLabel,
    currency: resolvedCurrency,
  };

  // Today's Clock State
  const todayRecord = myAttendance.find((a) => a.date && String(a.date).split("T")[0] === todayStr);
  const isCheckedIn = !!todayRecord && !!todayRecord.checkIn && !todayRecord.checkOut;

  // Compute real upcoming shift from assigned shifts (never fabricate fake "DEMAIN / 08:00 — 17:00")
  const upcomingShift = useMemo(() => {
    const candidates = (myShifts || [])
      .filter((s: any) => s && (s.startTime || s.start_time || s.date || s.shiftDate))
      .map((s: any) => {
        const dateStr = String(s.date || s.shiftDate || "").substring(0, 10);
        return {
          name: s.name || s.title || s.shiftName || "Horaire planifié",
          date: dateStr,
          startTime: s.startTime || s.start_time || "",
          endTime: s.endTime || s.end_time || "",
        };
      });

    const datedUpcoming = candidates
      .filter((s) => s.date && s.date >= todayStr)
      .sort((a, b) => a.date.localeCompare(b.date));

    if (datedUpcoming.length > 0) return datedUpcoming[0];
    if (candidates.length > 0 && candidates[0].startTime) return candidates[0];
    return null;
  }, [myShifts, todayStr]);

  // Handle Clock In / Clock Out via Server-Authoritative Check-In/Check-Out APIs
  const handleClockIn = async () => {
    if (isMissingEmployeeRecord || !resolvedEmployee.id) {
      toast.error("Votre compte n'est pas rattaché à une fiche employé RH. Contactez votre responsable.");
      return;
    }

    setIsClockingIn(true);
    try {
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
        const fallbackPlannedHours = empHoursRes.dailyHours ?? 0;
        const idempotencyKey = `ws_in_${resolvedEmployee.id}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        const session = await AttendanceRepository.checkIn({
          employeeId: resolvedEmployee.id,
          businessId: resolvedEmployee.business_id,
          branchId: resolvedEmployee.branchId || "",
          method: "MANUAL",
          deviceId: "workspace_web",
          location: "Espace Employé",
          actor: actorPayload,
          idempotencyKey
        });

        const serverDate = session?.date || todayStr;
        const serverCheckIn = session?.checkIn || "--:--";
        const resolvedPlanned = typeof session?.plannedHours === "number" ? session.plannedHours : fallbackPlannedHours;
        const newRecord: AttendanceRecord = {
          id: session?.sessionId || `ATT-${resolvedEmployee.id}-${serverDate}`,
          employeeId: resolvedEmployee.id,
          employeeName: resolvedEmployee.name,
          business_id: resolvedEmployee.business_id,
          branchId: session?.branchId || resolvedEmployee.branchId || "",
          departmentId: resolvedEmployee.departmentId,
          date: serverDate,
          checkIn: serverCheckIn,
          checkOut: null,
          plannedHours: resolvedPlanned,
          realHours: 0,
          actualHours: 0,
          lateMinutes: session?.lateMinutes ?? 0,
          variance: -resolvedPlanned,
          status: (session?.status as any) || "IN_PROGRESS"
        };

        setOptimisticAttendance((prev) => {
          const filtered = prev.filter((r) => r.id !== newRecord.id && r.date !== newRecord.date);
          return [newRecord, ...filtered];
        });
        onAddAttendanceSim?.(newRecord);
        toast.success(`Pointage d'entrée enregistré à ${serverCheckIn}`);
      } else if (!todayRecord.checkOut) {
        const activeSessionId = (await AttendanceRepository.getActiveSession(resolvedEmployee.id)) || todayRecord.id;
        const idempotencyKey = `ws_out_${resolvedEmployee.id}_${activeSessionId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const session = await AttendanceRepository.checkOut({
          sessionId: activeSessionId,
          employeeId: resolvedEmployee.id,
          businessId: resolvedEmployee.business_id,
          method: "MANUAL",
          actor: actorPayload,
          deviceId: "workspace_web",
          idempotencyKey
        });

        const serverCheckOut = session?.checkOut || "--:--";
        const computedRealHours =
          typeof session?.realHours === "number"
            ? session.realHours
            : (typeof session?.totalMinutes === "number"
                ? Number((session.totalMinutes / 60).toFixed(2))
                : 0);
        const planned = typeof todayRecord.plannedHours === "number" ? todayRecord.plannedHours : 0;
        const updatedRecord: AttendanceRecord = {
          ...todayRecord,
          checkOut: serverCheckOut,
          realHours: computedRealHours,
          actualHours: computedRealHours,
          variance: typeof session?.variance === "number"
            ? session.variance
            : Number((computedRealHours - planned).toFixed(2)),
          overtimeMinutes: session?.overtimeMinutes ?? todayRecord.overtimeMinutes,
          earlyDepartureMinutes: session?.earlyDepartureMinutes ?? todayRecord.earlyDepartureMinutes,
          status: (session?.status as any) || todayRecord.status
        };

        setOptimisticAttendance((prev) => {
          const filtered = prev.filter((r) => r.id !== updatedRecord.id && r.date !== updatedRecord.date);
          return [updatedRecord, ...filtered];
        });
        onAddAttendanceSim?.(updatedRecord);
        toast.success(`Pointage de sortie enregistré à ${serverCheckOut}`);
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
          bannerSubtitle: "FINOPS ERP - ESPACE EMPLOYÉ SSOT",
          refRh: "RÉFÉRENCE EMPLOYÉ",
          affectation: "DÉPARTEMENT",
          clockIn: isCheckedIn ? "POINTER SORTIE" : "POINTER ENTRÉE",
        }}
        onClockIn={handleClockIn}
        isClockingIn={isClockingIn}
        buttonText={isCheckedIn ? "POINTER SORTIE" : "POINTER ENTRÉE"}
        showClockIn={isSupervisorOrManager && !isMissingEmployeeRecord}
      />

      {isMissingEmployeeRecord && (
        <div
          id="workspace-unlinked-employee-banner"
          className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs font-mono flex flex-col sm:flex-row sm:items-center justify-between gap-2"
        >
          <span>
            Compte non rattaché à une fiche employé RH canonique. Le pointage et les soumissions personnelles sont désactivés jusqu'au rattachement par l'administration RH.
          </span>
        </div>
      )}

      {workspaceContextLoading && !workspaceContextError && (
        <div
          id="workspace-context-loading-banner"
          className="px-4 py-2.5 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-200 text-xs font-mono flex items-center gap-2.5"
        >
          <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0 text-indigo-300" />
          <span>Chargement du contexte opérationnel de votre Espace Employé…</span>
        </div>
      )}

      {(workspaceContextError || scorecardError) && (
        <div
          id="workspace-context-error-banner"
          role="alert"
          className="p-4 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-xs font-mono flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{workspaceContextError || scorecardError}</span>
          </div>
          {workspaceContextError && (
            <button
              type="button"
              onClick={() => refreshWorkspaceContext()}
              disabled={workspaceContextLoading}
              className="px-3 py-1.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/30 text-rose-100 text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${workspaceContextLoading ? "animate-spin" : ""}`} />
              Réessayer
            </button>
          )}
        </div>
      )}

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
        <EnterpriseErrorBoundary
          key={activeTab}
          sectionName={`EMPLOYEE_WORKSPACE_${String(activeTab).toUpperCase()}`}
          onReset={() => refreshWorkspaceContext()}
        >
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
                        <p className="text-xs text-slate-500 font-mono font-bold uppercase tracking-widest mt-1">
                          {upcomingShift ? upcomingShift.name : "Aucun shift planifié"}
                        </p>
                      </div>
                    </div>
                    <div className="text-right">
                      {upcomingShift ? (
                        <>
                          <div className="text-xl sm:text-2xl font-black text-indigo-400 tracking-tight">
                            {upcomingShift.date ? formatDateOnlyFR(upcomingShift.date) : "Planifié"}
                          </div>
                          <div className="text-[11px] text-slate-400 font-mono font-bold tracking-widest uppercase">
                            {upcomingShift.startTime && upcomingShift.endTime
                              ? `${upcomingShift.startTime} — ${upcomingShift.endTime}`
                              : "Horaire à confirmer"}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="text-base font-black text-slate-400 tracking-tight uppercase">Non disponible</div>
                          <div className="text-[11px] text-slate-500 font-mono font-bold tracking-widest uppercase">
                            Voir Mon Planning
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {/* RIGHT: BADGE PREVIEW */}
                <div className="lg:col-span-5">
                  <div className="sticky top-8">
                    <InteractiveQrBadge
                      employee={resolvedEmployee}
                      badge={activeBadge}
                      latestBadge={resolvedLatestBadge}
                      effectiveStatus={resolvedBadgeStatus}
                      branchName={branchName}
                      deptName={deptName}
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
                  transactions={combinedTransactions}
                  attendanceRecords={myAttendance}
                  payrollRecords={myPayroll}
                  payrollCycles={effectivePayrollCycles}
                  payrollInputsSnapshots={payrollInputsSnapshots}
                  salaryAdvances={
                    salaryAdvances.length > 0 ? salaryAdvances : optionalBusinessCtx?.salaryAdvances || []
                  }
                  payrollBonuses={
                    payrollBonuses.length > 0 ? payrollBonuses : optionalBusinessCtx?.payrollBonuses || []
                  }
                  payrollDeductions={
                    payrollDeductions.length > 0
                      ? payrollDeductions
                      : optionalBusinessCtx?.payrollDeductions || []
                  }
                  businessSettings={effectiveSettings}
                  workspaceControls={workspaceControls}
                  payrollTaxPolicy={workspaceTaxPolicy}
                  payrollTaxHistory={workspaceTaxHistory}
                  expenseClaims={workspaceExpenseClaims}
                  deptName={deptName}
                  branchName={branchName}
                  onAddTransactionSim={(newTx) => {
                    setSessionTransactions((prev) => [newTx, ...prev.filter((t) => t.id !== newTx.id)]);
                  }}
                  onRefreshWorkspaceData={refreshWorkspaceContext}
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
                  payrollCycles={effectivePayrollCycles}
                  attendanceRules={effectiveAttendanceRules}
                  userRole={String(identity?.role || resolvedEmployee.role || "EMPLOYEE")}
                  canWebClockIn={isSupervisorOrManager && !isMissingEmployeeRecord}
                  isMissingEmployeeRecord={isMissingEmployeeRecord}
                  onRefreshRequested={refreshWorkspaceContext}
                />
              )}

              {activeTab === "badge" && (
                <MyBadgeSection
                  employee={resolvedEmployee}
                  badge={activeBadge}
                  latestBadge={resolvedLatestBadge}
                  effectiveStatus={resolvedBadgeStatus}
                  isLoadingBadge={isLoadingBadge}
                  onBadgeIssued={(issued) => {
                    setFetchedBadge(issued);
                    setLatestBadgeRecord(issued);
                    setBadgeEffectiveStatus("ACTIVE");
                  }}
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
                  scopedTeamLeaves={scopedTeamLeaves}
                  allowedTeamEmployeeIds={allowedTeamEmployeeIds}
                  attendanceRecords={combinedAttendance}
                  attendanceLoading={attendanceLoading}
                  attendanceError={attendanceError}
                  onRetryAttendance={onRetryAttendance}
                  businessTimezone={
                    attendanceTimezone ||
                    businessSettings?.timezone ||
                    attendanceRules?.timezone ||
                    null
                  }
                  shifts={shifts}
                  departments={departments}
                  branches={branches}
                  tw={{}}
                />
              )}
            </motion.div>
          )}
        </AnimatePresence>
        </EnterpriseErrorBoundary>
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
