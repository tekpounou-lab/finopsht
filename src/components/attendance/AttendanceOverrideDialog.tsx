import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  FileWarning,
  Loader2,
  Lock,
  Moon,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  Users,
  X
} from "lucide-react";
import { toast } from "sonner";
import { AttendanceRecord, Branch, Department, Employee, Role } from "../../types";
import { AttendanceRepository } from "../../repositories/AttendanceRepository";
import {
  DEFAULT_BUSINESS_TIMEZONE,
  ManualOverrideStatus,
  TenantAttendanceRulesConfig,
  computeManualOverrideMetrics,
  formatMinutesAsDurationLabel,
  getTodayInBusinessTimezone,
  normalizeManualOverrideStatus,
  normalizeTimeHHMM,
  validateOverrideJustification
} from "../../domains/attendance/manualOverrideCalculator";

export interface SearchableEmployeeOption {
  id: string;
  name: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  matricule: string | null;
  employeeCode: string | null;
  branchId: string | null;
  departmentId: string | null;
  role: string | null;
  status: string;
  isActive: boolean;
  canOverride: boolean;
  disabledReason: string | null;
  scheduledStartTime: string | null;
  standardHoursPerDay: number | null;
  isServerVerified?: boolean;
}

export function canAllowAttendanceOverrideCommit(params: {
  hasSelectedEmployee: boolean;
  selectedEmployeeCanOverride: boolean;
  selectedEmployeeServerVerified: boolean;
  serverRecordVerified: boolean;
  isLoadingRecord: boolean;
  searchError: string | null;
  recordLoadError: string | null;
  payrollLocked: boolean;
  duplicateConflict: boolean;
  calcValid: boolean;
  justificationValid: boolean;
  isSubmitting: boolean;
}): boolean {
  return Boolean(
    params.hasSelectedEmployee &&
      params.selectedEmployeeCanOverride &&
      params.selectedEmployeeServerVerified &&
      params.serverRecordVerified &&
      !params.isLoadingRecord &&
      !params.searchError &&
      !params.recordLoadError &&
      !params.payrollLocked &&
      !params.duplicateConflict &&
      params.calcValid &&
      params.justificationValid &&
      !params.isSubmitting
  );
}

interface AttendanceOverrideDialogProps {
  isOpen: boolean;
  onClose: () => void;
  employees?: Employee[];
  attendanceRecords?: AttendanceRecord[];
  branches?: Branch[];
  departments?: Department[];
  currentRole: Role;
  currentUser: any;
  current_business_id: string;
  initialRecord?: AttendanceRecord | null;
  onSave?: (updatedRecord: AttendanceRecord, reason: string) => Promise<void> | void;
  onOverrideSuccess?: (savedRecord: AttendanceRecord) => void;
  onAddForensicLog?: (log: any) => void;
}

const STATUS_OPTIONS: Array<{ value: ManualOverrideStatus; label: string; badgeClass: string }> = [
  {
    value: "NORMAL",
    label: "NORMAL (Présent)",
    badgeClass: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
  },
  {
    value: "LATE",
    label: "LATE (En retard)",
    badgeClass: "bg-amber-500/15 text-amber-300 border-amber-500/30"
  },
  {
    value: "ABSENT",
    label: "ABSENT",
    badgeClass: "bg-rose-500/15 text-rose-300 border-rose-500/30"
  },
  {
    value: "EXCUSED",
    label: "EXCUSED (Absence excusée)",
    badgeClass: "bg-sky-500/15 text-sky-300 border-sky-500/30"
  }
];

const QUICK_REASONS = [
  "Oubli de pointage vérifié par le responsable",
  "Dysfonctionnement borne / panne électrique",
  "Mission externe / déplacement professionnel validé",
  "Correction d'heure de sortie suite à quart prolongé",
  "Absence justifiée / justificatif médical reçu"
];

function generateClientIdempotencyKey(employeeId: string, date: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `ov_${employeeId}_${date}_${rand}`;
}

function formatStatusLabel(status: string | null | undefined): string {
  if (!status) return "—";
  const found = STATUS_OPTIONS.find((s) => s.value === String(status).toUpperCase());
  return found ? found.label : String(status);
}

function normalizeLocalSearchText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export default function AttendanceOverrideDialog({
  isOpen,
  onClose,
  employees = [],
  branches = [],
  departments = [],
  currentRole,
  currentUser,
  current_business_id,
  initialRecord = null,
  onOverrideSuccess
}: AttendanceOverrideDialogProps) {
  // 1. Employee autocomplete search state
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchableEmployeeOption[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchErrorCode, setSearchErrorCode] = useState<string | null>(null);
  const [isDropdownOpen, setIsDropdownOpen] = useState(true);
  const [selectedEmployee, setSelectedEmployee] = useState<SearchableEmployeeOption | null>(null);
  const [hasMoreEmployees, setHasMoreEmployees] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  // 2. Date & Server record lookup state
  const [businessTimezone, setBusinessTimezone] = useState<string>(DEFAULT_BUSINESS_TIMEZONE);
  const [date, setDate] = useState<string>(() => getTodayInBusinessTimezone(DEFAULT_BUSINESS_TIMEZONE));
  const [isLoadingRecord, setIsLoadingRecord] = useState(false);
  const [serverRecordVerified, setServerRecordVerified] = useState(false);
  const [recordLoadError, setRecordLoadError] = useState<string | null>(null);
  const [recordLoadErrorCode, setRecordLoadErrorCode] = useState<string | null>(null);
  const [existingRecord, setExistingRecord] = useState<AttendanceRecord | null>(null);
  const [tenantRules, setTenantRules] = useState<TenantAttendanceRulesConfig | null>(null);
  const [payrollLocked, setPayrollLocked] = useState(false);
  const [payrollLockReason, setPayrollLockReason] = useState<string | null>(null);
  const [duplicateConflict, setDuplicateConflict] = useState(false);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const employeesRef = useRef(employees);
  employeesRef.current = employees;
  const businessTzRef = useRef(businessTimezone);
  businessTzRef.current = businessTimezone;

  // 3. Manual time inputs & status & justification
  const [checkIn, setCheckIn] = useState<string>("");
  const [checkOut, setCheckOut] = useState<string>("");
  const [status, setStatus] = useState<ManualOverrideStatus>("NORMAL");
  const [statusTouched, setStatusTouched] = useState<boolean>(false);
  const [reason, setReason] = useState<string>("");

  // 4. Confirmation diff & submission state
  const [showConfirmDiff, setShowConfirmDiff] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submitLockRef = useRef(false);
  const idempotencyKeyRef = useRef<string | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const lookupSeqRef = useRef(0);

  const branchNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of branches) {
      if (b?.id) map.set(b.id, b.name || b.id);
    }
    return map;
  }, [branches]);

  const deptNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of departments) {
      if (d?.id) map.set(d.id, d.name || d.id);
    }
    return map;
  }, [departments]);

  const resetForm = useCallback(
    (tz: string = DEFAULT_BUSINESS_TIMEZONE) => {
      setSearchQuery("");
      setSearchResults([]);
      setSearchError(null);
      setSearchErrorCode(null);
      setIsDropdownOpen(true);
      setSelectedEmployee(null);
      setHasMoreEmployees(false);
      setNextCursor(null);
      setDate(getTodayInBusinessTimezone(tz));
      setExistingRecord(null);
      setServerRecordVerified(false);
      setRecordLoadError(null);
      setRecordLoadErrorCode(null);
      setPayrollLocked(false);
      setPayrollLockReason(null);
      setDuplicateConflict(false);
      setConflictMessage(null);
      setSearchTruncated(false);
      setCheckIn("");
      setCheckOut("");
      setStatus("NORMAL");
      setStatusTouched(false);
      setReason("");
      setShowConfirmDiff(false);
      setSubmitError(null);
      submitLockRef.current = false;
      idempotencyKeyRef.current = null;
    },
    []
  );

  // Initialize modal state ONLY when modal opens or targeted initialRecord.id changes
  // (never wipe operator inputs when parent employees list or timezone updates!)
  const initialRecordId = initialRecord?.id || null;
  useEffect(() => {
    if (!isOpen) return;

    if (initialRecord) {
      const matchedEmp = employeesRef.current.find((e) => e.id === initialRecord.employeeId);
      const preselected: SearchableEmployeeOption = {
        id: initialRecord.employeeId,
        name: matchedEmp?.name || initialRecord.employeeName || initialRecord.employeeId,
        firstName: (matchedEmp as any)?.firstName || null,
        lastName: (matchedEmp as any)?.lastName || null,
        email: matchedEmp?.email || null,
        matricule:
          (matchedEmp as any)?.matricule ||
          (matchedEmp as any)?.registrationNumber ||
          (matchedEmp as any)?.badgeNumber ||
          null,
        employeeCode: (matchedEmp as any)?.employeeCode || (matchedEmp as any)?.code || null,
        branchId: matchedEmp?.branchId || initialRecord.branchId || null,
        departmentId: matchedEmp?.departmentId || initialRecord.departmentId || null,
        role: matchedEmp?.role || null,
        status: String((matchedEmp as any)?.status || "ACTIVE"),
        isActive: String((matchedEmp as any)?.status || "ACTIVE").toUpperCase() !== "INACTIVE",
        canOverride: true,
        disabledReason: null,
        scheduledStartTime: (matchedEmp as any)?.scheduledStartTime || null,
        standardHoursPerDay: (matchedEmp as any)?.standardHoursPerDay || null
      };
      setSelectedEmployee(preselected);
      setSearchQuery(preselected.name);
      setSearchError(null);
      setSearchErrorCode(null);
      setServerRecordVerified(false);
      setRecordLoadError(null);
      setRecordLoadErrorCode(null);
      setDate(initialRecord.date || getTodayInBusinessTimezone(businessTzRef.current));
      setExistingRecord(initialRecord);
      setCheckIn(normalizeTimeHHMM(initialRecord.checkIn) || "");
      setCheckOut(normalizeTimeHHMM(initialRecord.checkOut) || "");
      setStatus(normalizeManualOverrideStatus(initialRecord.status) || "NORMAL");
      setStatusTouched(true);
      setReason(initialRecord.overrideReason || "");
      setShowConfirmDiff(false);
      setSubmitError(null);
      setDuplicateConflict(false);
      setConflictMessage(null);
      setIsDropdownOpen(false);
      idempotencyKeyRef.current = null;
    } else {
      resetForm(businessTzRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialRecordId, resetForm]);

  // Close autocomplete dropdown on outside click
  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setIsDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen]);

  // Local tenant-scoped company employee list (instant display & seamless merge with server search)
  const localCompanyEmployees = useMemo<SearchableEmployeeOption[]>(() => {
    const normalizedRole = String(currentRole || "").trim().toUpperCase();
    const actorBranchId = String(currentUser?.branch_id || currentUser?.branchId || "").trim();
    const isBranchScopedManager = normalizedRole === "MANAGER" && Boolean(actorBranchId);

    const mapped: SearchableEmployeeOption[] = [];
    const seen = new Set<string>();

    for (const emp of employees) {
      if (!emp || !emp.id || seen.has(emp.id)) continue;
      const empBiz = String(emp.business_id || (emp as any).businessId || "").trim();
      if (current_business_id && empBiz && empBiz !== current_business_id) continue;
      if ((emp as any).deleted === true) continue;

      const empBranchId = String(emp.branchId || (emp as any).branch_id || "").trim() || null;
      if (isBranchScopedManager && empBranchId && empBranchId !== actorBranchId) continue;

      const rawStatus = String((emp as any).status || "ACTIVE").trim().toUpperCase();
      const isActive =
        (emp as any).active !== false &&
        !["INACTIVE", "SUSPENDED", "TERMINATED", "ARCHIVED", "DELETED"].includes(rawStatus);

      const firstName = (emp as any).firstName || (emp as any).first_name || null;
      const lastName = (emp as any).lastName || (emp as any).last_name || null;
      const fullName =
        emp.name ||
        (emp as any).displayName ||
        (emp as any).fullName ||
        [firstName, lastName].filter(Boolean).join(" ").trim() ||
        emp.id;

      seen.add(emp.id);
      mapped.push({
        id: emp.id,
        name: fullName,
        firstName,
        lastName,
        email: emp.email || null,
        matricule:
          (emp as any).matricule ||
          (emp as any).registrationNumber ||
          (emp as any).registration_number ||
          (emp as any).badgeNumber ||
          null,
        employeeCode: (emp as any).employeeCode || (emp as any).code || null,
        branchId: empBranchId,
        departmentId: String(emp.departmentId || (emp as any).department_id || "").trim() || null,
        role: emp.role || null,
        status: rawStatus || (isActive ? "ACTIVE" : "INACTIVE"),
        isActive,
        canOverride: isActive,
        disabledReason: isActive ? null : "Employé inactif ou suspendu.",
        scheduledStartTime: (emp as any).scheduledStartTime || null,
        standardHoursPerDay:
          typeof (emp as any).standardHoursPerDay === "number" ? (emp as any).standardHoursPerDay : null,
        isServerVerified: false
      });
    }

    mapped.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return a.name.localeCompare(b.name, "fr");
    });

    return mapped;
  }, [employees, current_business_id, currentRole, currentUser]);

  // Strict verification boundary:
  // - When server search succeeds (!searchError), display authoritative server results only.
  // - When server search is unavailable (searchError), display local employees strictly as
  //   unverified read-only preview (isServerVerified: false) — never usable for override writes.
  const displayedEmployees = useMemo<SearchableEmployeeOption[]>(() => {
    if (!searchError) {
      return searchResults;
    }

    const qNorm = normalizeLocalSearchText(searchQuery);
    const tokens = qNorm ? qNorm.split(/\s+/).filter(Boolean) : [];

    const matchesLocalQuery = (emp: SearchableEmployeeOption): boolean => {
      if (tokens.length === 0) return true;
      const fields = [
        emp.name,
        emp.firstName,
        emp.lastName,
        emp.email,
        emp.matricule,
        emp.employeeCode,
        emp.id,
        emp.branchId ? branchNameById.get(emp.branchId) || emp.branchId : null,
        emp.departmentId ? deptNameById.get(emp.departmentId) || emp.departmentId : null
      ]
        .map(normalizeLocalSearchText)
        .filter(Boolean);
      return tokens.every((tok) => fields.some((f) => f.includes(tok)));
    };

    return localCompanyEmployees.filter(matchesLocalQuery);
  }, [searchError, searchResults, localCompanyEmployees, searchQuery, branchNameById, deptNameById]);

  // Dynamic server-backed debounced employee search (bounded pagination + exact ID/email/matricule lookup)
  useEffect(() => {
    if (!isOpen) return;
    if (selectedEmployee) return;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setIsSearching(true);
      setSearchError(null);
      setSearchErrorCode(null);
      try {
        const res = await AttendanceRepository.searchEmployeesForOverride({
          query: searchQuery.trim(),
          businessId: current_business_id,
          limit: 50
        });
        if (cancelled) return;
        setSearchResults(
          res.employees.map((emp) => ({
            ...emp,
            isServerVerified: true
          }))
        );
        setSearchTruncated(Boolean(res.truncated));
        setHasMoreEmployees(Boolean(res.hasMore && res.nextCursor));
        setNextCursor(res.nextCursor || null);
        if (res.timezone) {
          setBusinessTimezone(res.timezone);
        }
      } catch (err: any) {
        if (cancelled) return;
        setSearchResults([]);
        setSearchTruncated(false);
        setHasMoreEmployees(false);
        setNextCursor(null);
        setSearchErrorCode(typeof err?.code === "string" ? err.code : null);
        setSearchError(err?.message || "Impossible de rechercher les employés.");
      } finally {
        if (!cancelled) setIsSearching(false);
      }
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isOpen, searchQuery, selectedEmployee, current_business_id]);

  const handleLoadMoreEmployees = useCallback(async () => {
    if (!nextCursor || isLoadingMore) return;
    setIsLoadingMore(true);
    try {
      const res = await AttendanceRepository.searchEmployeesForOverride({
        query: searchQuery.trim(),
        businessId: current_business_id,
        limit: 50,
        cursor: nextCursor
      });
      setSearchResults((prev) => {
        const map = new Map(prev.map((e) => [e.id, e]));
        for (const emp of res.employees) {
          map.set(emp.id, { ...emp, isServerVerified: true });
        }
        return Array.from(map.values());
      });
      setHasMoreEmployees(Boolean(res.hasMore && res.nextCursor));
      setNextCursor(res.nextCursor || null);
      setSearchTruncated(Boolean(res.truncated));
    } catch (err: any) {
      toast.error(err?.message || "Impossible de charger plus d'employés.");
    } finally {
      setIsLoadingMore(false);
    }
  }, [nextCursor, isLoadingMore, searchQuery, current_business_id]);

  // Fetch authoritative server attendance record & tenant rules when (selectedEmployee, date) changes
  useEffect(() => {
    if (!isOpen || !selectedEmployee || !date) return;

    const seq = ++lookupSeqRef.current;
    setIsLoadingRecord(true);
    setServerRecordVerified(false);
    setRecordLoadError(null);
    setRecordLoadErrorCode(null);
    setSubmitError(null);
    setShowConfirmDiff(false);
    idempotencyKeyRef.current = null;

    AttendanceRepository.getAttendanceForEmployeeDate({
      employeeId: selectedEmployee.id,
      date,
      businessId: current_business_id
    })
      .then((res) => {
        if (lookupSeqRef.current !== seq) return;
        setServerRecordVerified(true);
        setBusinessTimezone(res.timezone || DEFAULT_BUSINESS_TIMEZONE);
        setTenantRules({
          ...res.rules,
          scheduledStartTime:
            selectedEmployee.scheduledStartTime || res.rules?.scheduledStartTime || null,
          standardHoursPerDay:
            selectedEmployee.standardHoursPerDay || res.rules?.standardHoursPerDay || 8
        });
        setPayrollLocked(Boolean(res.payrollLocked));
        setPayrollLockReason(res.payrollLockReason || null);
        // Only treat duplicate as blocking if user did NOT open from a specific row initialRecord
        const isUnresolvedDuplicate = Boolean(res.duplicateConflict && !initialRecord?.id);
        setDuplicateConflict(isUnresolvedDuplicate);
        setConflictMessage(isUnresolvedDuplicate ? res.conflictMessage : null);

        // If opened from a specific row (initialRecord), keep targeting that exact recordId if still present
        const authoritativeRecord =
          initialRecord && res.record && res.record.id === initialRecord.id
            ? res.record
            : initialRecord && res.duplicateConflict
              ? initialRecord
              : res.record;

        if (res.exists && authoritativeRecord) {
          setExistingRecord(authoritativeRecord);
          const normStatus = normalizeManualOverrideStatus(authoritativeRecord.status) || "NORMAL";
          setStatus(normStatus);
          setStatusTouched(true);
          if (normStatus === "ABSENT" || normStatus === "EXCUSED") {
            setCheckIn("");
            setCheckOut("");
          } else {
            setCheckIn(normalizeTimeHHMM(authoritativeRecord.checkIn) || "");
            setCheckOut(normalizeTimeHHMM(authoritativeRecord.checkOut) || "");
          }
        } else {
          setExistingRecord(null);
          setCheckIn("");
          setCheckOut("");
          setStatus("NORMAL");
          setStatusTouched(false);
        }
      })
      .catch((err: any) => {
        if (lookupSeqRef.current !== seq) return;
        setExistingRecord(null);
        setServerRecordVerified(false);
        setRecordLoadErrorCode(typeof err?.code === "string" ? err.code : null);
        setRecordLoadError(err?.message || "Impossible de charger le pointage pour cette date.");
      })
      .finally(() => {
        if (lookupSeqRef.current === seq) {
          setIsLoadingRecord(false);
        }
      });
  }, [isOpen, selectedEmployee, date, current_business_id]);

  // Reset idempotency key if user edits form values
  const invalidateDraftKey = useCallback(() => {
    idempotencyKeyRef.current = null;
    setSubmitError(null);
    setShowConfirmDiff(false);
  }, []);

  const isAbsenceStatus = status === "ABSENT" || status === "EXCUSED";

  // Live SSOT calculation identical to backend ServerAttendanceService
  const liveCalc = useMemo(() => {
    return computeManualOverrideMetrics({
      date,
      checkIn: isAbsenceStatus ? null : checkIn || null,
      checkOut: isAbsenceStatus ? null : checkOut || null,
      status,
      plannedHours:
        existingRecord?.plannedHours ||
        selectedEmployee?.standardHoursPerDay ||
        tenantRules?.standardHoursPerDay ||
        8,
      allowOvernight: true,
      rules: tenantRules
    });
  }, [
    date,
    checkIn,
    checkOut,
    status,
    isAbsenceStatus,
    existingRecord,
    selectedEmployee,
    tenantRules
  ]);

  // Auto-suggest status based on tenant scheduledStartTime ONLY when user hasn't manually overridden status
  useEffect(() => {
    if (
      !statusTouched &&
      !isAbsenceStatus &&
      liveCalc.hasScheduleRule &&
      liveCalc.suggestedStatus &&
      liveCalc.suggestedStatus !== status
    ) {
      setStatus(liveCalc.suggestedStatus);
    }
  }, [statusTouched, isAbsenceStatus, liveCalc.hasScheduleRule, liveCalc.suggestedStatus, status]);

  const justificationCheck = useMemo(() => validateOverrideJustification(reason), [reason]);

  const handleSelectEmployee = (emp: SearchableEmployeeOption) => {
    if (searchError || emp.isServerVerified === false) {
      toast.error(
        "Action bloquée (fail-closed) : la recherche serveur est indisponible. Impossible de valider une dérogation depuis une liste locale non vérifiée."
      );
      return;
    }
    if (!emp.canOverride) {
      toast.error(emp.disabledReason || "Cet employé ne peut pas faire l'objet d'une dérogation.");
      return;
    }
    setSelectedEmployee(emp);
    setSearchQuery(emp.name);
    setIsDropdownOpen(false);
    invalidateDraftKey();
  };

  const handleClearEmployee = () => {
    setSelectedEmployee(null);
    setSearchQuery("");
    setExistingRecord(null);
    setServerRecordVerified(false);
    setRecordLoadError(null);
    setRecordLoadErrorCode(null);
    setPayrollLocked(false);
    setPayrollLockReason(null);
    setCheckIn("");
    setCheckOut("");
    setStatus("NORMAL");
    setStatusTouched(false);
    setIsDropdownOpen(true);
    invalidateDraftKey();
  };

  const handleStatusChange = (nextStatus: ManualOverrideStatus) => {
    setStatus(nextStatus);
    setStatusTouched(true);
    if (nextStatus === "ABSENT" || nextStatus === "EXCUSED") {
      setCheckIn("");
      setCheckOut("");
    }
    invalidateDraftKey();
  };

  const selectedEmployeeServerVerified = Boolean(
    selectedEmployee && selectedEmployee.isServerVerified !== false
  );

  const canPrepareSubmit = canAllowAttendanceOverrideCommit({
    hasSelectedEmployee: Boolean(selectedEmployee),
    selectedEmployeeCanOverride: Boolean(selectedEmployee?.canOverride),
    selectedEmployeeServerVerified,
    serverRecordVerified,
    isLoadingRecord,
    searchError,
    recordLoadError,
    payrollLocked,
    duplicateConflict,
    calcValid: liveCalc.valid,
    justificationValid: justificationCheck.valid,
    isSubmitting
  });

  const handleRequestConfirmation = (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);

    if (!selectedEmployee) {
      setSubmitError("Veuillez rechercher et sélectionner explicitement un employé vérifié par le serveur.");
      return;
    }
    if (searchError || selectedEmployee.isServerVerified === false || !serverRecordVerified || recordLoadError) {
      setSubmitError(
        recordLoadError ||
          searchError ||
          "Service serveur indisponible (fail-closed) : aucune dérogation ne peut être enregistrée sans vérification serveur."
      );
      return;
    }
    if (duplicateConflict) {
      setSubmitError(
        conflictMessage ||
          "Plusieurs pointages existent pour cette date. Sélectionnez la ligne exacte dans le registre."
      );
      return;
    }
    if (payrollLocked) {
      setSubmitError(payrollLockReason || "Cette période de paie est verrouillée.");
      return;
    }
    if (!liveCalc.valid) {
      setSubmitError(liveCalc.errorMessage || "Horaires ou statut invalides.");
      return;
    }
    if (!justificationCheck.valid) {
      setSubmitError(justificationCheck.errorMessage || "La justification est obligatoire.");
      return;
    }

    setShowConfirmDiff(true);
  };

  const handleConfirmedCommit = async () => {
    if (submitLockRef.current || isSubmitting || !selectedEmployee) return;
    if (
      !canAllowAttendanceOverrideCommit({
        hasSelectedEmployee: Boolean(selectedEmployee),
        selectedEmployeeCanOverride: Boolean(selectedEmployee.canOverride),
        selectedEmployeeServerVerified,
        serverRecordVerified,
        isLoadingRecord,
        searchError,
        recordLoadError,
        payrollLocked,
        duplicateConflict,
        calcValid: liveCalc.valid,
        justificationValid: justificationCheck.valid,
        isSubmitting
      })
    ) {
      setSubmitError(
        recordLoadError ||
          searchError ||
          "Enregistrement refusé (fail-closed) : vérification serveur requise."
      );
      setShowConfirmDiff(false);
      return;
    }

    submitLockRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);

    // Keep the exact same idempotencyKey across retries of the exact same submission
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = generateClientIdempotencyKey(selectedEmployee.id, date);
    }

    try {
      const expectedUpdatedAt = existingRecord
        ? existingRecord.updatedAt || "__EXISTS__"
        : null;

      const result = await AttendanceRepository.submitManualOverride({
        recordId: existingRecord?.id,
        employeeId: selectedEmployee.id,
        businessId: current_business_id,
        branchId: selectedEmployee.branchId || existingRecord?.branchId || undefined,
        departmentId: selectedEmployee.departmentId || existingRecord?.departmentId || undefined,
        date,
        checkIn: isAbsenceStatus ? null : liveCalc.checkIn,
        checkOut: isAbsenceStatus ? null : liveCalc.checkOut,
        status: liveCalc.status,
        plannedHours: liveCalc.plannedHours,
        allowOvernight: true,
        timezone: businessTimezone,
        idempotencyKey: idempotencyKeyRef.current,
        expectedUpdatedAt,
        reason: justificationCheck.trimmed
      });

      toast.success(
        result.created
          ? `Pointage manuel créé et audité pour ${selectedEmployee.name} (${date}).`
          : `Dérogation de pointage enregistrée et auditée pour ${selectedEmployee.name} (${date}).`
      );

      if (onOverrideSuccess) {
        onOverrideSuccess(result.record);
      }

      idempotencyKeyRef.current = null;
      setShowConfirmDiff(false);
      onClose();
    } catch (err: any) {
      // Keep modal open and preserve inputs so the operator sees the exact server error
      const msg =
        err?.message ||
        "Échec de l'enregistrement de la dérogation côté serveur. Aucune modification n'a été appliquée.";
      setSubmitError(msg);
      setShowConfirmDiff(false);
      toast.error(msg);
    } finally {
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 bg-slate-950/85 backdrop-blur-sm z-50 flex items-center justify-center p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="attendance-override-dialog-title"
    >
      <div className="bg-slate-900 border border-amber-500/40 rounded-2xl shadow-2xl w-full max-w-2xl overflow-hidden my-auto">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 bg-slate-950/60">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h3
                id="attendance-override-dialog-title"
                className="text-base font-bold text-slate-100 leading-tight"
              >
                Dérogation de Pointage
              </h3>
              <p className="text-[11px] text-slate-400">
                Correction manuelle tracée et auditée · Fuseau métier :{" "}
                <span className="text-amber-300 font-mono">{businessTimezone}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => !isSubmitting && onClose()}
            disabled={isSubmitting}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition-colors disabled:opacity-40"
            aria-label="Fermer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleRequestConfirmation} className="p-6 space-y-5 max-h-[82vh] overflow-y-auto">
          {/* Global Submit Error Banner */}
          {submitError && (
            <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/40 text-rose-200 text-xs">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <div className="leading-relaxed">{submitError}</div>
            </div>
          )}

          {/* 1. RECHERCHE DYNAMIQUE DE L'EMPLOYÉ */}
          <div ref={searchBoxRef} className="relative">
            <label className="block text-[11px] font-bold text-slate-300 uppercase tracking-wider mb-1.5">
              1. Recherche de l'employé *
            </label>

            {selectedEmployee ? (
              <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-950 border border-emerald-500/40">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
                    <UserCheck className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-bold text-slate-100 truncate">
                        {selectedEmployee.name}
                      </span>
                      {selectedEmployee.matricule && (
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                          {selectedEmployee.matricule}
                        </span>
                      )}
                      <span
                        className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                          selectedEmployee.isActive
                            ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                            : "bg-rose-500/15 text-rose-300 border-rose-500/30"
                        }`}
                      >
                        {selectedEmployee.isActive ? "ACTIF" : "INACTIF"}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 flex items-center gap-2 flex-wrap mt-0.5">
                      {selectedEmployee.email && <span>{selectedEmployee.email}</span>}
                      {selectedEmployee.branchId && (
                        <span className="inline-flex items-center gap-1">
                          <Building2 className="w-3 h-3 text-slate-500" />
                          {branchNameById.get(selectedEmployee.branchId) || selectedEmployee.branchId}
                        </span>
                      )}
                      {selectedEmployee.departmentId && (
                        <span>
                          · {deptNameById.get(selectedEmployee.departmentId) || selectedEmployee.departmentId}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleClearEmployee}
                  disabled={isSubmitting}
                  className="text-xs font-semibold text-slate-400 hover:text-amber-300 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 transition-colors shrink-0"
                >
                  Changer
                </button>
              </div>
            ) : (
              <div>
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onFocus={() => setIsDropdownOpen(true)}
                    onClick={() => setIsDropdownOpen(true)}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setIsDropdownOpen(true);
                    }}
                    placeholder="Rechercher ou sélectionner un employé de l'entreprise..."
                    className="w-full bg-slate-950 border border-slate-700 focus:border-amber-500 rounded-xl pl-9 pr-16 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 outline-none transition-colors"
                    autoComplete="off"
                    disabled={isSubmitting}
                  />
                  <div className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                    {isSearching && (
                      <Loader2 className="w-4 h-4 text-amber-400 animate-spin" />
                    )}
                    <button
                      type="button"
                      onClick={() => setIsDropdownOpen((prev) => !prev)}
                      disabled={isSubmitting}
                      className="p-1 text-slate-400 hover:text-amber-300 rounded-md hover:bg-slate-800/80 transition-colors cursor-pointer"
                      aria-label={
                        isDropdownOpen
                          ? "Masquer la liste des employés"
                          : "Afficher la liste des employés de l'entreprise"
                      }
                      title={
                        isDropdownOpen
                          ? "Masquer la liste"
                          : "Afficher la liste des employés"
                      }
                    >
                      {isDropdownOpen ? (
                        <ChevronUp className="w-4 h-4" />
                      ) : (
                        <ChevronDown className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                {isDropdownOpen && (
                  <div className="mt-2 w-full bg-slate-950 border border-slate-700 rounded-xl shadow-xl overflow-hidden">
                    <div className="px-3.5 py-2 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between gap-2 text-[11px]">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-slate-300">
                        <Users className="w-3.5 h-3.5 text-amber-400" />
                        Employés de l'entreprise ({displayedEmployees.length})
                      </span>
                      {searchQuery.trim() && (
                        <button
                          type="button"
                          onClick={() => setSearchQuery("")}
                          className="text-amber-300 hover:text-amber-200 font-medium cursor-pointer"
                        >
                          Tout afficher
                        </button>
                      )}
                    </div>

                    {searchError && (
                      <div className="px-3.5 py-2.5 text-[11px] text-rose-200 bg-rose-500/15 border-b border-rose-500/30 flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
                        <div className="leading-relaxed">
                          <span className="font-bold">
                            Service de recherche serveur indisponible
                            {searchErrorCode ? ` [${searchErrorCode}]` : ""} — Écriture bloquée (fail-closed)
                          </span>
                          <p className="text-rose-200/90 mt-0.5">{searchError}</p>
                          {displayedEmployees.length > 0 && (
                            <p className="text-amber-300 mt-1">
                              Aperçu local affiché en lecture seule uniquement. La sélection et toute dérogation restent bloquées tant que la vérification serveur est inaccessible.
                            </p>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="max-h-60 overflow-y-auto divide-y divide-slate-800/80">
                      {searchError && displayedEmployees.length === 0 ? (
                        <div className="p-3 text-xs text-rose-300 flex items-center gap-2">
                          <AlertTriangle className="w-4 h-4 shrink-0" />
                          <span>{searchError}</span>
                        </div>
                      ) : isSearching && displayedEmployees.length === 0 ? (
                        <div className="p-4 text-xs text-slate-400 flex items-center justify-center gap-2">
                          <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                          Chargement des employés de l'entreprise...
                        </div>
                      ) : displayedEmployees.length === 0 ? (
                        <div className="p-4 text-xs text-slate-400 text-center">
                          Aucun employé correspondant dans votre périmètre autorisé.
                        </div>
                      ) : (
                        <>
                          {displayedEmployees.map((emp) => {
                            const isSelectable = Boolean(
                              !searchError && emp.canOverride && emp.isServerVerified !== false
                            );
                            return (
                              <button
                                key={emp.id}
                                type="button"
                                onClick={() => handleSelectEmployee(emp)}
                                disabled={!isSelectable}
                                className={`w-full text-left px-3.5 py-2.5 transition-colors flex items-center justify-between gap-2 ${
                                  isSelectable
                                    ? "hover:bg-slate-800/90 cursor-pointer"
                                    : "opacity-55 cursor-not-allowed bg-slate-900/50"
                                }`}
                              >
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="text-sm font-semibold text-slate-100 truncate">
                                      {emp.name}
                                    </span>
                                    {emp.isServerVerified === false && (
                                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30">
                                        NON VÉRIFIÉ SERVEUR
                                      </span>
                                    )}
                                    {(emp.matricule || emp.employeeCode) && (
                                      <span className="text-[10px] font-mono text-amber-300/90 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded">
                                        {emp.matricule || emp.employeeCode}
                                      </span>
                                    )}
                                    {emp.role && (
                                      <span className="text-[10px] font-mono text-slate-400 bg-slate-900 border border-slate-800 px-1.5 py-0.5 rounded">
                                        {emp.role}
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-[11px] text-slate-400 truncate mt-0.5">
                                    {[
                                      emp.email,
                                      emp.branchId ? branchNameById.get(emp.branchId) || emp.branchId : null,
                                      emp.departmentId
                                        ? deptNameById.get(emp.departmentId) || emp.departmentId
                                        : null
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  </div>
                                </div>
                                <span
                                  className={`text-[10px] font-bold px-2 py-0.5 rounded border shrink-0 ${
                                    emp.isActive
                                      ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/30"
                                      : "bg-rose-500/10 text-rose-300 border-rose-500/30"
                                  }`}
                                >
                                  {emp.isActive ? "ACTIF" : "INACTIF"}
                                </span>
                              </button>
                            );
                          })}
                          {hasMoreEmployees && (
                            <div className="p-2 text-center bg-slate-900/60">
                              <button
                                type="button"
                                onClick={handleLoadMoreEmployees}
                                disabled={isLoadingMore}
                                className="text-xs font-semibold text-amber-300 hover:text-amber-200 px-3 py-1 rounded-lg hover:bg-slate-800 transition-colors disabled:opacity-50 cursor-pointer inline-flex items-center gap-1.5"
                              >
                                {isLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                Charger plus d'employés
                              </button>
                            </div>
                          )}
                          {searchTruncated && (
                            <div className="px-3 py-1.5 text-[10px] text-slate-400 text-center bg-slate-900/40">
                              Affinez votre recherche par nom, email ou matricule pour filtrer davantage.
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 2. DATE DU POINTAGE */}
          <div>
            <label className="block text-[11px] font-bold text-slate-300 uppercase tracking-wider mb-1.5">
              2. Date du pointage *
            </label>
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <div className="relative flex-1">
                <Calendar className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="date"
                  value={date}
                  onChange={(e) => {
                    setDate(e.target.value);
                    invalidateDraftKey();
                  }}
                  disabled={isSubmitting}
                  className="w-full bg-slate-950 border border-slate-700 focus:border-amber-500 rounded-xl pl-9 pr-3 py-2.5 text-sm text-slate-100 font-mono outline-none transition-colors"
                  required
                />
              </div>

              {selectedEmployee && (
                <div className="text-xs shrink-0">
                  {isLoadingRecord ? (
                    <span className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 text-slate-300 border border-slate-700">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                      Vérification serveur...
                    </span>
                  ) : existingRecord ? (
                    <span className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-amber-500/10 text-amber-300 border border-amber-500/30 font-semibold">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Pointage existant (modification)
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-sky-500/10 text-sky-300 border border-sky-500/30 font-semibold">
                      <FileWarning className="w-3.5 h-3.5" />
                      Aucun pointage (création manuelle)
                    </span>
                  )}
                </div>
              )}
            </div>

            {recordLoadError && (
              <div className="mt-2 p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/35 text-xs text-rose-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
                <div>
                  <span className="font-bold">
                    Vérification serveur impossible{recordLoadErrorCode ? ` [${recordLoadErrorCode}]` : ""} — Écriture bloquée (fail-closed)
                  </span>
                  <p className="mt-0.5 text-rose-200/90">{recordLoadError}</p>
                </div>
              </div>
            )}

            {duplicateConflict && conflictMessage && (
              <div className="mt-2.5 flex items-start gap-2 p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold">Conflit de doublons détecté : </span>
                  {conflictMessage}
                </div>
              </div>
            )}

            {searchTruncated && !selectedEmployee && (
              <p className="mt-1.5 text-[11px] text-amber-300">
                Résultats partiels (grande entreprise). Affinez avec le matricule ou l'email exact.
              </p>
            )}

            {payrollLocked && (
              <div className="mt-2.5 flex items-start gap-2 p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-200 text-xs">
                <Lock className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold">Période de paie verrouillée : </span>
                  {payrollLockReason ||
                    "Impossible de modifier ou créer un pointage sur un cycle de paie clôturé."}
                </div>
              </div>
            )}
          </div>

          {/* 3 & 4. HEURE D'ENTRÉE & HEURE DE SORTIE */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
                  3. Heure d'entrée
                </label>
                {checkIn && !isAbsenceStatus && (
                  <button
                    type="button"
                    onClick={() => {
                      setCheckIn("");
                      invalidateDraftKey();
                    }}
                    className="text-[10px] text-slate-400 hover:text-rose-300"
                  >
                    Effacer
                  </button>
                )}
              </div>
              <div className="relative">
                <Clock className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="time"
                  value={isAbsenceStatus ? "" : checkIn}
                  onChange={(e) => {
                    setCheckIn(e.target.value);
                    invalidateDraftKey();
                  }}
                  disabled={isAbsenceStatus || isSubmitting || payrollLocked}
                  className="w-full bg-slate-950 border border-slate-700 focus:border-amber-500 rounded-xl pl-9 pr-3 py-2.5 text-sm text-slate-100 font-mono outline-none disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
                  4. Heure de sortie
                </label>
                {checkOut && !isAbsenceStatus && (
                  <button
                    type="button"
                    onClick={() => {
                      setCheckOut("");
                      invalidateDraftKey();
                    }}
                    className="text-[10px] text-slate-400 hover:text-rose-300"
                  >
                    Effacer
                  </button>
                )}
              </div>
              <div className="relative">
                <Clock className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="time"
                  value={isAbsenceStatus ? "" : checkOut}
                  onChange={(e) => {
                    setCheckOut(e.target.value);
                    invalidateDraftKey();
                  }}
                  disabled={isAbsenceStatus || isSubmitting || payrollLocked}
                  className="w-full bg-slate-950 border border-slate-700 focus:border-amber-500 rounded-xl pl-9 pr-3 py-2.5 text-sm text-slate-100 font-mono outline-none disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                />
              </div>
            </div>
          </div>

          {liveCalc.valid && liveCalc.isOvernightShift && (
            <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-indigo-500/15 border border-indigo-400/35 text-indigo-200 text-xs">
              <Moon className="w-4 h-4 text-indigo-300 shrink-0" />
              <span>
                <strong>Quart de nuit détecté :</strong> la sortie à{" "}
                <span className="font-mono font-bold">{liveCalc.checkOutHHMM}</span> est comptabilisée le
                lendemain (<span className="font-mono font-bold">{liveCalc.checkOutDate}</span>).
              </span>
            </div>
          )}

          {/* 5. DURÉE TRAVAILLÉE CALCULÉE AUTOMATIQUEMENT */}
          <div className="rounded-xl bg-slate-950 border border-slate-800 p-4">
            <div className="flex items-center justify-between mb-3">
              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                5. Durée travaillée calculée automatiquement
              </span>
              {liveCalc.valid && liveCalc.isIncomplete ? (
                <span className="text-[11px] font-bold px-2.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  Pointage incomplet
                </span>
              ) : liveCalc.valid ? (
                <span className="text-sm font-black font-mono text-emerald-400">
                  {liveCalc.displayDuration} ({liveCalc.realHours.toFixed(2)}h)
                </span>
              ) : (
                <span className="text-xs font-semibold text-rose-400">Validation requise</span>
              )}
            </div>

            {!liveCalc.valid ? (
              <p className="text-xs text-rose-300">{liveCalc.errorMessage}</p>
            ) : liveCalc.isIncomplete ? (
              <div className="text-xs text-amber-200/90 space-y-1">
                <p>
                  {liveCalc.incompleteReason === "MISSING_CHECK_OUT"
                    ? `Entrée enregistrée à ${liveCalc.checkInHHMM}, aucune heure de sortie saisie.`
                    : `Sortie enregistrée à ${liveCalc.checkOutHHMM}, aucune heure d'entrée saisie.`}
                </p>
                <p className="text-slate-400">
                  Aucune heure manquante ne sera inventée. Le pointage sera enregistré comme incomplet (0.00h).
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="bg-slate-900/80 rounded-lg p-2.5 border border-slate-800/80">
                  <div className="text-[10px] text-slate-500 uppercase">Entrée</div>
                  <div className="font-mono font-bold text-slate-200 mt-0.5">
                    {liveCalc.checkInHHMM || "—"}
                  </div>
                </div>
                <div className="bg-slate-900/80 rounded-lg p-2.5 border border-slate-800/80">
                  <div className="text-[10px] text-slate-500 uppercase">Sortie</div>
                  <div className="font-mono font-bold text-slate-200 mt-0.5">
                    {liveCalc.checkOutHHMM || "—"}
                    {liveCalc.isOvernightShift ? " (+1j)" : ""}
                  </div>
                </div>
                <div className="bg-slate-900/80 rounded-lg p-2.5 border border-slate-800/80">
                  <div className="text-[10px] text-slate-500 uppercase">
                    {liveCalc.breakMinutesApplied > 0 ? "Brut / Pause" : "Durée brute"}
                  </div>
                  <div className="font-mono font-bold text-slate-200 mt-0.5">
                    {formatMinutesAsDurationLabel(liveCalc.grossMinutes)}
                    {liveCalc.breakMinutesApplied > 0 && (
                      <span className="text-amber-300 text-[10px] ml-1">
                        (-{liveCalc.breakMinutesApplied}m)
                      </span>
                    )}
                  </div>
                </div>
                <div className="bg-slate-900/80 rounded-lg p-2.5 border border-slate-800/80">
                  <div className="text-[10px] text-slate-500 uppercase">Durée nette / Écart</div>
                  <div className="font-mono font-bold text-emerald-300 mt-0.5">
                    {liveCalc.realHours.toFixed(2)}h{" "}
                    <span
                      className={`text-[10px] ${
                        liveCalc.variance > 0
                          ? "text-emerald-400"
                          : liveCalc.variance < 0
                            ? "text-rose-400"
                            : "text-slate-400"
                      }`}
                    >
                      ({liveCalc.variance > 0 ? `+${liveCalc.variance}h` : `${liveCalc.variance}h`})
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 6. STATUT DE PRÉSENCE */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
                6. Statut de présence *
              </label>
              {liveCalc.hasScheduleRule &&
                liveCalc.suggestedStatus &&
                !isAbsenceStatus &&
                liveCalc.suggestedStatus !== status && (
                  <button
                    type="button"
                    onClick={() => handleStatusChange(liveCalc.suggestedStatus!)}
                    className="text-[11px] text-amber-300 hover:text-amber-200 underline underline-offset-2"
                  >
                    Appliquer suggestion horaire ({liveCalc.suggestedStatus}
                    {liveCalc.lateMinutes > 0 ? ` · +${liveCalc.lateMinutes} min` : ""})
                  </button>
                )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {STATUS_OPTIONS.map((opt) => {
                const active = status === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => handleStatusChange(opt.value)}
                    disabled={isSubmitting || payrollLocked}
                    className={`px-3 py-2.5 rounded-xl border text-xs font-bold transition-all text-center ${
                      active
                        ? `${opt.badgeClass} ring-1 ring-amber-400/60`
                        : "bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-600 hover:text-slate-200"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {isAbsenceStatus && (
              <p className="mt-2 text-[11px] text-slate-400">
                Le statut <strong className="text-slate-200">{status}</strong> enregistre 0.00h travaillée
                sans heure d'entrée ni de sortie.
              </p>
            )}
          </div>

          {/* 7. JUSTIFICATION OBLIGATOIRE */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
                7. Justification légale & d'audit (Obligatoire) *
              </label>
              <span
                className={`text-[10px] font-mono ${
                  justificationCheck.valid ? "text-emerald-400" : "text-amber-400"
                }`}
              >
                {reason.trim().length} car. (min. 3)
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5 mb-2">
              {QUICK_REASONS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setReason(preset);
                    invalidateDraftKey();
                  }}
                  disabled={isSubmitting}
                  className="text-[10px] px-2.5 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 border border-slate-700/80 transition-colors"
                >
                  {preset}
                </button>
              ))}
            </div>

            <textarea
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                invalidateDraftKey();
              }}
              rows={3}
              placeholder="Décrivez précisément la raison métier de cette dérogation (consigné de façon immuable dans l'audit forensic)..."
              disabled={isSubmitting || payrollLocked}
              className="w-full bg-slate-950 border border-slate-700 focus:border-amber-500 rounded-xl p-3 text-sm text-slate-100 placeholder:text-slate-500 outline-none resize-none transition-colors"
              required
            />
          </div>

          {/* CONFIRMATION DIFF AVANT / APRÈS */}
          {showConfirmDiff && selectedEmployee && liveCalc.valid && (
            <div className="rounded-xl bg-amber-500/10 border border-amber-500/40 p-4 space-y-3">
              <div className="flex items-center gap-2 text-amber-300 text-xs font-bold uppercase tracking-wider">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                Confirmation avant écriture auditée ({existingRecord ? "Modification" : "Création"})
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="bg-slate-950/90 border border-slate-800 rounded-lg p-3 space-y-1">
                  <div className="text-[10px] font-bold uppercase text-slate-500">
                    Anciennes valeurs
                  </div>
                  {existingRecord ? (
                    <>
                      <div className="text-slate-300">
                        Entrée : <span className="font-mono">{existingRecord.checkIn || "—"}</span>
                      </div>
                      <div className="text-slate-300">
                        Sortie : <span className="font-mono">{existingRecord.checkOut || "—"}</span>
                      </div>
                      <div className="text-slate-300">
                        Durée :{" "}
                        <span className="font-mono">
                          {typeof existingRecord.realHours === "number"
                            ? `${existingRecord.realHours.toFixed(2)}h`
                            : "—"}
                        </span>
                      </div>
                      <div className="text-slate-300">
                        Statut : <span className="font-semibold">{formatStatusLabel(existingRecord.status)}</span>
                      </div>
                    </>
                  ) : (
                    <div className="text-slate-400 italic">
                      Aucun pointage existant pour le {date}.
                    </div>
                  )}
                </div>

                <div className="bg-slate-950/90 border border-emerald-500/30 rounded-lg p-3 space-y-1">
                  <div className="text-[10px] font-bold uppercase text-emerald-400 flex items-center gap-1">
                    <ArrowRight className="w-3 h-3" /> Nouvelles valeurs
                  </div>
                  <div className="text-slate-100">
                    Entrée : <span className="font-mono font-bold">{liveCalc.checkIn || "—"}</span>
                  </div>
                  <div className="text-slate-100">
                    Sortie :{" "}
                    <span className="font-mono font-bold">
                      {liveCalc.checkOut || "—"}
                      {liveCalc.isOvernightShift && liveCalc.checkOutDate
                        ? ` (${liveCalc.checkOutDate})`
                        : ""}
                    </span>
                  </div>
                  <div className="text-slate-100">
                    Durée :{" "}
                    <span className="font-mono font-bold text-emerald-300">
                      {liveCalc.isIncomplete
                        ? "Pointage incomplet (0.00h)"
                        : `${liveCalc.displayDuration} (${liveCalc.realHours.toFixed(2)}h)`}
                    </span>
                  </div>
                  <div className="text-slate-100">
                    Statut : <span className="font-bold">{formatStatusLabel(liveCalc.status)}</span>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => setShowConfirmDiff(false)}
                  disabled={isSubmitting}
                  className="px-3.5 py-2 rounded-lg text-xs font-semibold text-slate-300 hover:bg-slate-800 transition-colors"
                >
                  Modifier encore
                </button>
                <button
                  type="button"
                  onClick={handleConfirmedCommit}
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition-colors inline-flex items-center gap-2 disabled:opacity-50"
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      Enregistrement sécurisé...
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="w-4 h-4" />
                      Confirmer l'enregistrement audité
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {/* 8 & 9. BOUTONS ANNULER / ENREGISTRER ET AUDITER */}
          <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-800">
            <button
              type="button"
              onClick={() => !isSubmitting && onClose()}
              disabled={isSubmitting}
              className="px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors disabled:opacity-40"
            >
              Annuler
            </button>
            <button
              type="submit"
              disabled={!canPrepareSubmit || showConfirmDiff}
              className="px-5 py-2.5 rounded-xl text-sm font-bold bg-amber-500 hover:bg-amber-400 text-amber-950 transition-colors inline-flex items-center gap-2 disabled:opacity-45 disabled:cursor-not-allowed shadow-lg shadow-amber-500/15"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Audit en cours...
                </>
              ) : (
                <>
                  <ShieldAlert className="w-4 h-4" />
                  Enregistrer et auditer
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
