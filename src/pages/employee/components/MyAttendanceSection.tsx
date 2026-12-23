import React, { useState, useEffect, useMemo, useCallback } from "react";
import { createPortal } from "react-dom";
import {
  Clock,
  AlertTriangle,
  CheckCircle2,
  FileText,
  Send,
  Calendar,
  AlertCircle,
  X,
  ChevronRight,
  ChevronDown,
  RefreshCw,
  Info,
  Eye,
  Maximize2,
  ShieldCheck,
  QrCode,
  Timer,
  TrendingUp,
  UserX,
  CalendarDays,
  ChevronLeft
} from "lucide-react";
import { auth } from "../../../lib/firebase";
import { Employee, AttendanceRecord, PayrollCycle } from "../../../types";
import { AttendanceRepository } from "../../../repositories/AttendanceRepository";
import { motion, AnimatePresence } from "motion/react";
import {
  AttendancePeriodPreset,
  AttendanceRulesExtended,
  CanonicalAttendanceStatus,
  EvaluatedAttendanceRecord,
  computeAttendancePeriodRange,
  evaluateAttendanceRecordForDisplay,
  formatDateOnlyFR,
  formatDateShortFR,
  roundHours
} from "../../../domains/attendance/attendanceCalculator";
import {
  DEFAULT_BUSINESS_TIMEZONE,
  getTodayInBusinessTimezone
} from "../../../domains/attendance/manualOverrideCalculator";

export interface AttendanceJustificationItem {
  id: string;
  attendanceId: string;
  employeeId: string;
  date?: string;
  note: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  reviewNote?: string | null;
  reviewedByName?: string | null;
  reviewedAt?: string | null;
  createdAt?: string;
}

export interface MyAttendanceSectionProps {
  employee: Employee;
  attendanceRecords: AttendanceRecord[];
  deptName: string;
  branchName: string;
  tw: any;
  payrollCycles?: PayrollCycle[];
  attendanceRules?: AttendanceRulesExtended | null;
  userRole?: string;
  canWebClockIn?: boolean;
  isMissingEmployeeRecord?: boolean;
  onRefreshRequested?: () => void;
}

const STATUS_META: Record<
  CanonicalAttendanceStatus,
  { label: string; badgeClass: string }
> = {
  NORMAL: {
    label: "Présent",
    badgeClass: "bg-emerald-500/10 text-emerald-400 border-emerald-500/25"
  },
  IN_PROGRESS: {
    label: "En cours",
    badgeClass: "bg-cyan-500/10 text-cyan-400 border-cyan-500/25"
  },
  LATE: {
    label: "En retard",
    badgeClass: "bg-amber-500/10 text-amber-400 border-amber-500/25"
  },
  INCOMPLETE: {
    label: "Incomplet",
    badgeClass: "bg-orange-500/10 text-orange-400 border-orange-500/25"
  },
  ABSENT: {
    label: "Absent",
    badgeClass: "bg-rose-500/10 text-rose-400 border-rose-500/25"
  },
  EXCUSED: {
    label: "Excusé",
    badgeClass: "bg-sky-500/10 text-sky-400 border-sky-500/25"
  },
  FLAGGED: {
    label: "Signalé",
    badgeClass: "bg-rose-500/15 text-rose-300 border-rose-500/35"
  },
  OVERTIME: {
    label: "Heures sup.",
    badgeClass: "bg-indigo-500/10 text-indigo-400 border-indigo-500/25"
  },
  PENDING_REVIEW: {
    label: "En révision",
    badgeClass: "bg-violet-500/10 text-violet-300 border-violet-500/25"
  }
};

const JUSTIFICATION_STATUS_META: Record<
  "PENDING" | "APPROVED" | "REJECTED",
  { label: string; className: string }
> = {
  PENDING: {
    label: "En attente",
    className: "bg-amber-500/10 text-amber-400 border-amber-500/30"
  },
  APPROVED: {
    label: "Approuvé",
    className: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30"
  },
  REJECTED: {
    label: "Refusé",
    className: "bg-rose-500/10 text-rose-400 border-rose-500/30"
  }
};

const METHOD_LABELS: Record<string, string> = {
  QR: "Badge QR",
  NFC: "Badge NFC",
  MANUAL: "Manuel",
  BIOMETRIC: "Biométrique"
};

function formatHoursLabel(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return "Non disponible";
  const rounded = roundHours(val, 2);
  return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(2)}h`;
}

function formatMinutesLabel(mins: number): string {
  if (!mins || mins <= 0) return "—";
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${String(m).padStart(2, "0")}m`;
}

function formatTimeShort(raw?: string | null): string {
  if (!raw || typeof raw !== "string") return "—";
  const trimmed = raw.trim();
  const m = /^(\d{2}:\d{2})/.exec(trimmed);
  return m ? m[1] : trimmed;
}

const PAGE_SIZE = 15;

export const MyAttendanceSection: React.FC<MyAttendanceSectionProps> = ({
  employee,
  attendanceRecords = [],
  deptName,
  branchName,
  payrollCycles: propPayrollCycles = [],
  attendanceRules: propRules = null,
  userRole,
  canWebClockIn = false,
  isMissingEmployeeRecord = false,
  onRefreshRequested
}) => {
  const [periodPreset, setPeriodPreset] = useState<AttendancePeriodPreset>("THIS_MONTH");
  const [customStartDate, setCustomStartDate] = useState("");
  const [customEndDate, setCustomEndDate] = useState("");
  const [statusFilter, setStatusFilter] = useState<"ALL" | CanonicalAttendanceStatus>("ALL");
  const [showRulesPanel, setShowRulesPanel] = useState(false);
  const [showInlineHistory, setShowInlineHistory] = useState(true);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  // Server-authoritative state (strictly employee-scoped via /api/attendance/my-history)
  const [serverRecords, setServerRecords] = useState<AttendanceRecord[]>([]);
  const [justifications, setJustifications] = useState<AttendanceJustificationItem[]>([]);
  const [serverRules, setServerRules] = useState<AttendanceRulesExtended | null>(propRules);
  const [serverTimezone, setServerTimezone] = useState<string>(
    propRules?.timezone || DEFAULT_BUSINESS_TIMEZONE
  );
  const [serverPayrollCycles, setServerPayrollCycles] = useState<PayrollCycle[]>(propPayrollCycles);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [serverHasMore, setServerHasMore] = useState(false);
  const [serverNextCursor, setServerNextCursor] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  // Day Detail modal
  const [detailRecord, setDetailRecord] = useState<{
    record: AttendanceRecord;
    eval: EvaluatedAttendanceRecord;
    justification?: AttendanceJustificationItem;
  } | null>(null);

  // Justification modal
  const [showJustificationModal, setShowJustificationModal] = useState(false);
  const [selectedRecord, setSelectedRecord] = useState<AttendanceRecord | null>(null);
  const [justificationNote, setJustificationNote] = useState("");
  const [sending, setSending] = useState(false);
  const [successMsg, setSuccessMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  const normalizedRole = String(userRole || employee?.role || "").trim().toUpperCase();
  const isAuditorReadOnly = normalizedRole === "AUDITOR" || normalizedRole === "GUEST";

  const effectiveRules: AttendanceRulesExtended | null = serverRules || propRules;
  const effectiveTimezone = effectiveRules?.timezone || serverTimezone || DEFAULT_BUSINESS_TIMEZONE;
  const effectiveCycles = serverPayrollCycles.length > 0 ? serverPayrollCycles : propPayrollCycles;
  const todayStr = useMemo(
    () => getTodayInBusinessTimezone(effectiveTimezone),
    [effectiveTimezone]
  );

  const periodRange = useMemo(
    () =>
      computeAttendancePeriodRange({
        preset: periodPreset,
        todayDateStr: todayStr,
        payrollCycles: effectiveCycles,
        customStart: customStartDate,
        customEnd: customEndDate
      }),
    [periodPreset, todayStr, effectiveCycles, customStartDate, customEndDate]
  );

  const fetchMyAttendance = useCallback(
    async (opts?: { append?: boolean; cursor?: number }) => {
      if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
        setLastSyncedAt(new Date().toLocaleTimeString("fr-FR"));
        return;
      }
      if (opts?.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setLoadError(null);
      }

      try {
        const res = await AttendanceRepository.getMyAttendanceHistory({
          limit: 100,
          cursor: opts?.cursor || 0
        });
        if (opts?.append) {
          setServerRecords((prev) => {
            const byId = new Map<string, AttendanceRecord>();
            prev.forEach((r) => byId.set(r.id, r));
            res.records.forEach((r) => byId.set(r.id, r));
            return Array.from(byId.values());
          });
        } else {
          setServerRecords(res.records);
        }
        setJustifications(res.justifications || []);
        if (res.rules && Object.keys(res.rules).length > 0) {
          setServerRules(res.rules as AttendanceRulesExtended);
        }
        if (res.timezone) setServerTimezone(res.timezone);
        if (res.payrollCycles && res.payrollCycles.length > 0) {
          setServerPayrollCycles(res.payrollCycles as PayrollCycle[]);
        }
        setServerHasMore(Boolean(res.hasMore));
        setServerNextCursor(res.nextCursor ?? null);
        setLastSyncedAt(new Date().toLocaleTimeString("fr-FR"));
      } catch (err: any) {
        console.warn("[MyAttendanceSection] Failed to load server attendance history:", err);
        setLoadError(
          err?.message || "Impossible de synchroniser votre historique de présence."
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    []
  );

  useEffect(() => {
    fetchMyAttendance();
  }, [fetchMyAttendance, employee?.id]);

  // Reset pagination when period or status filter changes
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [periodPreset, customStartDate, customEndDate, statusFilter]);

  // Merge strictly self-scoped records (props + server API response) — zero tenant-wide scan
  const allMyRecords = useMemo(() => {
    const map = new Map<string, AttendanceRecord>();
    const empId = employee?.id;
    const empCode = (employee as any)?.employee_id;
    const empUid = (employee as any)?.firebase_uid;

    const belongsToSelf = (r: AttendanceRecord): boolean => {
      if (!r) return false;
      const rEmpId = r.employeeId || (r as any).employee_id;
      const rUid = (r as any).employeeUid || (r as any).firebase_uid;
      if (empId && rEmpId === empId) return true;
      if (empCode && rEmpId === empCode) return true;
      if (empUid && (rEmpId === empUid || rUid === empUid)) return true;
      return false;
    };

    (attendanceRecords || []).forEach((r) => {
      if (r?.id && belongsToSelf(r)) {
        map.set(r.id, r);
      }
    });

    serverRecords.forEach((r) => {
      if (!r?.id) return;
      const existing = map.get(r.id);
      if (!existing) {
        map.set(r.id, r);
      } else {
        const prevTs = new Date(existing.updatedAt || 0).getTime();
        const nextTs = new Date(r.updatedAt || 0).getTime();
        map.set(r.id, nextTs >= prevTs ? { ...existing, ...r } : { ...r, ...existing });
      }
    });

    return Array.from(map.values()).sort((a, b) => {
      const dateCmp = String(b.date || "").localeCompare(String(a.date || ""));
      if (dateCmp !== 0) return dateCmp;
      return String(b.checkIn || "").localeCompare(String(a.checkIn || ""));
    });
  }, [attendanceRecords, serverRecords, employee]);

  // Map justifications by attendanceId (latest first)
  const justificationByAttendanceId = useMemo(() => {
    const map = new Map<string, AttendanceJustificationItem>();
    for (const j of justifications) {
      if (!j?.attendanceId) continue;
      if (!map.has(j.attendanceId)) {
        map.set(j.attendanceId, j);
      }
    }
    return map;
  }, [justifications]);

  // Evaluate all records through single SSOT engine
  const evaluatedAll = useMemo(() => {
    return allMyRecords.map((record) => ({
      record,
      eval: evaluateAttendanceRecordForDisplay(record, todayStr, effectiveRules),
      justification: justificationByAttendanceId.get(record.id)
    }));
  }, [allMyRecords, todayStr, effectiveRules, justificationByAttendanceId]);

  // Filter strictly by selected period
  const periodEvaluated = useMemo(() => {
    return evaluatedAll.filter(({ record }) => {
      const d = String(record.date || "").slice(0, 10);
      if (periodRange.startDate && d && d < periodRange.startDate) return false;
      if (periodRange.endDate && d && d > periodRange.endDate) return false;
      return true;
    });
  }, [evaluatedAll, periodRange]);

  // Apply status filter on top of period records for the table
  const filteredRows = useMemo(() => {
    if (statusFilter === "ALL") return periodEvaluated;
    return periodEvaluated.filter((item) => item.eval.effectiveStatus === statusFilter);
  }, [periodEvaluated, statusFilter]);

  const paginatedRows = useMemo(
    () => filteredRows.slice(0, visibleCount),
    [filteredRows, visibleCount]
  );

  // Today's status summary
  const todaySummary = useMemo(() => {
    const todayEntry = evaluatedAll.find(
      (item) => String(item.record.date || "").slice(0, 10) === todayStr
    );
    if (!todayEntry) {
      return {
        label: "Non pointé aujourd'hui",
        className: "bg-slate-800/80 text-slate-300 border-slate-700"
      };
    }
    const { record, eval: ev } = todayEntry;
    if (ev.isInProgress) {
      return {
        label: `En poste depuis ${formatTimeShort(record.checkIn)}`,
        className: "bg-cyan-500/15 text-cyan-300 border-cyan-500/30"
      };
    }
    if (ev.effectiveStatus === "ABSENT") {
      return {
        label: "Absent aujourd'hui",
        className: "bg-rose-500/15 text-rose-300 border-rose-500/30"
      };
    }
    if (ev.effectiveStatus === "EXCUSED") {
      return {
        label: "Absence excusée",
        className: "bg-sky-500/15 text-sky-300 border-sky-500/30"
      };
    }
    if (ev.effectiveStatus === "FLAGGED" || ev.effectiveStatus === "INCOMPLETE") {
      return {
        label: "Pointage à vérifier",
        className: "bg-orange-500/15 text-orange-300 border-orange-500/30"
      };
    }
    return {
      label: `Journée terminée (${formatHoursLabel(ev.actualHours)})`,
      className: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
    };
  }, [evaluatedAll, todayStr]);

  // 7 Period KPIs computed strictly on `periodEvaluated` (SSOT)
  const kpis = useMemo(() => {
    let workedDays = 0;
    let totalActualHours = 0;
    let totalPlannedHours = 0;
    let hasAnyPlanned = false;
    let lateCount = 0;
    let totalLateMinutes = 0;
    let unjustifiedAbsences = 0;
    let excusedAbsences = 0;
    let totalOvertimeMinutes = 0;
    let incompleteOrCheckCount = 0;

    for (const { eval: ev } of periodEvaluated) {
      if (ev.countsAsWorkedDay) workedDays += 1;
      totalActualHours += ev.actualHours;
      if (ev.plannedHours !== null) {
        totalPlannedHours += ev.plannedHours;
        hasAnyPlanned = true;
      }
      if (ev.effectiveStatus === "LATE" || ev.lateMinutes > 0) {
        lateCount += 1;
        totalLateMinutes += ev.lateMinutes;
      }
      if (ev.countsAsUnjustifiedAbsence) unjustifiedAbsences += 1;
      if (ev.countsAsExcusedAbsence) excusedAbsences += 1;
      totalOvertimeMinutes += ev.overtimeMinutes;
      if (
        ev.effectiveStatus === "INCOMPLETE" ||
        ev.effectiveStatus === "FLAGGED" ||
        ev.effectiveStatus === "PENDING_REVIEW"
      ) {
        incompleteOrCheckCount += 1;
      }
    }

    return {
      workedDays,
      totalActualHours: roundHours(totalActualHours, 2),
      totalPlannedHours: hasAnyPlanned ? roundHours(totalPlannedHours, 2) : null,
      lateCount,
      totalLateMinutes,
      unjustifiedAbsences,
      excusedAbsences,
      overtimeHours: roundHours(totalOvertimeMinutes / 60, 2),
      totalOvertimeMinutes,
      incompleteOrCheckCount
    };
  }, [periodEvaluated]);

  const handleRefresh = async () => {
    await fetchMyAttendance();
    onRefreshRequested?.();
  };

  const handleOpenJustification = (record: AttendanceRecord) => {
    setSelectedRecord(record);
    setJustificationNote("");
    setErrorMsg("");
    setShowJustificationModal(true);
  };

  const handleSubmitJustification = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRecord) return;
    const trimmed = justificationNote.trim();
    if (trimmed.length < 3) {
      setErrorMsg("Veuillez saisir un motif d'au moins 3 caractères.");
      return;
    }

    setSending(true);
    setSuccessMsg("");
    setErrorMsg("");

    try {
      const created = await AttendanceRepository.submitJustification({
        businessId: employee.business_id,
        employeeId: employee.id,
        employeeName: employee.name,
        attendanceId: selectedRecord.id,
        date: selectedRecord.date,
        note: trimmed
      });

      setJustifications((prev) => [created, ...prev]);
      setSuccessMsg("Justificatif transmis au service RH et à votre responsable direct.");
      setShowJustificationModal(false);
      setJustificationNote("");
      setTimeout(() => setSuccessMsg(""), 5000);
    } catch (err: any) {
      console.error("Justification submission error:", err);
      setErrorMsg(err?.message || "Erreur lors de la soumission du justificatif.");
    } finally {
      setSending(false);
    }
  };

  const renderJustificationCell = (
    record: AttendanceRecord,
    ev: EvaluatedAttendanceRecord,
    justification?: AttendanceJustificationItem
  ) => {
    if (justification) {
      const meta = JUSTIFICATION_STATUS_META[justification.status] || JUSTIFICATION_STATUS_META.PENDING;
      return (
        <span
          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border ${meta.className}`}
          title={justification.reviewNote || justification.note}
        >
          {meta.label}
        </span>
      );
    }
    if (ev.canJustify && !isAuditorReadOnly && !isMissingEmployeeRecord) {
      return (
        <button
          type="button"
          onClick={() => handleOpenJustification(record)}
          className="px-2.5 py-1 bg-amber-500/10 border border-amber-500/30 text-amber-400 hover:bg-amber-500/20 rounded-lg text-[10px] font-mono font-bold transition cursor-pointer"
        >
          Justifier
        </button>
      );
    }
    return <span className="text-[10px] font-mono text-slate-600">—</span>;
  };

  const renderTableRows = (rows: typeof filteredRows) => {
    if (loading && rows.length === 0) {
      return (
        <tr>
          <td colSpan={11} className="py-10">
            <div className="space-y-3 animate-pulse">
              <div className="h-4 bg-slate-800 rounded w-full" />
              <div className="h-4 bg-slate-800 rounded w-5/6" />
              <div className="h-4 bg-slate-800 rounded w-4/6" />
            </div>
          </td>
        </tr>
      );
    }

    if (rows.length === 0) {
      return (
        <tr>
          <td colSpan={11} className="py-10 text-center text-slate-400 font-mono text-xs">
            Aucun enregistrement de présence pour la période et les filtres sélectionnés.
          </td>
        </tr>
      );
    }

    return rows.map(({ record, eval: ev, justification }) => {
      const isAutoClosed =
        String(record.status || "").toUpperCase() === "AUTO_CLOSED" ||
        String((record as any).checkOutSource || "").toUpperCase() === "AUTOMATIC" ||
        (record as any).autoCheckout === true;
      const statusMeta = isAutoClosed
        ? {
            label: "Sortie automatique",
            badgeClass: "bg-amber-500/15 text-amber-300 border-amber-500/35"
          }
        : STATUS_META[ev.effectiveStatus] || STATUS_META.NORMAL;
      const scheduleLabel =
        record.scheduledStartTime && record.scheduledEndTime
          ? `${formatTimeShort(record.scheduledStartTime)} – ${formatTimeShort(record.scheduledEndTime)}`
          : ev.plannedHours !== null
            ? formatHoursLabel(ev.plannedHours)
            : "Non disponible";

      const checkOutLabel = record.checkOut
        ? formatTimeShort(record.checkOut)
        : ev.isInProgress
          ? "En cours"
          : ev.effectiveStatus === "ABSENT" || ev.effectiveStatus === "EXCUSED"
            ? "—"
            : "Manquante";

      return (
        <tr
          key={record.id}
          className="text-slate-300 hover:bg-slate-900/60 transition-colors"
        >
          <td className="py-3 pr-3 font-mono font-bold text-slate-100 whitespace-nowrap">
            {formatDateShortFR(record.date)}
          </td>
          <td className="py-3 pr-3 font-mono text-slate-400 whitespace-nowrap">
            {scheduleLabel}
          </td>
          <td className="py-3 pr-3 font-mono text-cyan-400 whitespace-nowrap">
            {record.checkIn ? formatTimeShort(record.checkIn) : "—"}
          </td>
          <td className="py-3 pr-3 font-mono whitespace-nowrap">
            <span
              className={
                ev.isInProgress
                  ? "text-cyan-300"
                  : ev.isIncomplete
                    ? "text-orange-400 font-bold"
                    : "text-slate-300"
              }
            >
              {checkOutLabel}
            </span>
            {ev.isOvernightShift && (
              <span className="ml-1.5 px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 text-[9px] font-bold">
                +1j
              </span>
            )}
          </td>
          <td className="py-3 pr-3 font-mono text-slate-400 whitespace-nowrap">
            {ev.breakMinutes > 0 ? `${ev.breakMinutes}m` : "—"}
          </td>
          <td className="py-3 pr-3 font-mono font-bold text-slate-100 whitespace-nowrap">
            {ev.isInProgress
              ? "En cours"
              : ev.isIncomplete || ev.isFlagged
                ? "À vérifier"
                : formatHoursLabel(ev.actualHours)}
          </td>
          <td className="py-3 pr-3 font-mono whitespace-nowrap">
            <span className={ev.lateMinutes > 0 ? "text-amber-400 font-bold" : "text-slate-500"}>
              {formatMinutesLabel(ev.lateMinutes)}
            </span>
          </td>
          <td className="py-3 pr-3 font-mono whitespace-nowrap">
            <span className={ev.overtimeMinutes > 0 ? "text-indigo-400 font-bold" : "text-slate-500"}>
              {formatMinutesLabel(ev.overtimeMinutes)}
            </span>
          </td>
          <td className="py-3 pr-3 whitespace-nowrap">
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border font-mono uppercase ${statusMeta.badgeClass}`}
            >
              {statusMeta.label}
            </span>
          </td>
          <td className="py-3 pr-3 whitespace-nowrap">
            {renderJustificationCell(record, ev, justification)}
          </td>
          <td className="py-3 text-right whitespace-nowrap">
            <button
              type="button"
              onClick={() => setDetailRecord({ record, eval: ev, justification })}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 text-[10px] font-mono transition cursor-pointer"
              aria-label={`Voir le détail du ${formatDateOnlyFR(record.date)}`}
            >
              <Eye className="w-3 h-3" />
              Détails
            </button>
          </td>
        </tr>
      );
    });
  };

  return (
    <div className="space-y-6" id="view-attendance-section">
      {/* HEADER BAR */}
      <div className="glass p-5 md:p-6 rounded-2xl border border-slate-800 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="flex items-start gap-4">
            <div className="w-12 h-12 rounded-xl bg-cyan-500/10 flex items-center justify-center border border-cyan-500/20 shrink-0">
              <Clock className="w-6 h-6 text-cyan-400" />
            </div>
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <h3 className="text-base md:text-lg font-black text-slate-100 tracking-tight">
                  Ma Présence
                </h3>
                <span
                  data-testid="today-status-badge"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold border ${todaySummary.className}`}
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-current" />
                  {todaySummary.label}
                </span>
              </div>
              <p className="text-xs text-slate-400 font-mono">
                {employee?.name || "Collaborateur"} • {branchName || "Agence principale"} •{" "}
                {deptName || "Département"}
              </p>
              <p className="text-[11px] text-cyan-400 font-mono">
                Période active : {periodRange.label}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {lastSyncedAt && (
              <span className="text-[10px] font-mono text-slate-500">
                Dernière synchro : {lastSyncedAt}
              </span>
            )}
            <button
              type="button"
              onClick={handleRefresh}
              disabled={loading}
              className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-mono font-bold transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              Actualiser
            </button>
            <button
              type="button"
              onClick={() => setShowRulesPanel((prev) => !prev)}
              className="px-3.5 py-2 rounded-xl bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 text-xs font-mono font-bold transition flex items-center gap-1.5 cursor-pointer"
            >
              <Info className="w-3.5 h-3.5" />
              Règles de calcul
              <ChevronDown
                className={`w-3.5 h-3.5 transition-transform ${showRulesPanel ? "rotate-180" : ""}`}
              />
            </button>
          </div>
        </div>

        {/* Policy / Account Notices */}
        {isMissingEmployeeRecord && (
          <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">Profil RH non lié</p>
              <p className="text-rose-200/80 text-[11px]">
                Votre compte utilisateur n&apos;est pas encore associé à une fiche employé canonique.
                Contactez les RH pour activer le pointage et les justificatifs.
              </p>
            </div>
          </div>
        )}

        {isAuditorReadOnly ? (
          <div className="p-3 rounded-xl bg-slate-800/70 border border-slate-700 text-slate-300 text-[11px] font-mono flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-slate-400 shrink-0" />
            Mode lecture seule (Auditeur) : la soumission de pointages et justificatifs est désactivée.
          </div>
        ) : !canWebClockIn ? (
          <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 text-slate-400 text-[11px] font-mono flex items-center gap-2">
            <QrCode className="w-4 h-4 text-cyan-400 shrink-0" />
            Pointage par badge QR actif : présentez votre badge personnel au terminal Kiosk de votre agence pour enregistrer vos entrées et sorties.
          </div>
        ) : null}

        {/* Collapsible Calculation Rules Panel */}
        <AnimatePresence>
          {showRulesPanel && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              className="overflow-hidden"
            >
              <div className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs font-mono">
                <div>
                  <span className="text-[10px] text-slate-500 uppercase block">Fuseau horaire</span>
                  <span className="text-slate-200 font-bold">{effectiveTimezone}</span>
                </div>
                <div>
                  <span className="text-[10px] text-slate-500 uppercase block">Durée journalière</span>
                  <span className="text-slate-200 font-bold">
                    {typeof effectiveRules?.standardHoursPerDay === "number"
                      ? `${effectiveRules.standardHoursPerDay}h / jour`
                      : "Selon planning"}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-slate-500 uppercase block">Tolérance retard</span>
                  <span className="text-slate-200 font-bold">
                    {typeof effectiveRules?.lateToleranceMinutes === "number"
                      ? `${effectiveRules.lateToleranceMinutes} min`
                      : "0 min"}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-slate-500 uppercase block">Pause déduite</span>
                  <span className="text-slate-200 font-bold">
                    {typeof effectiveRules?.unpaidBreakMinutes === "number" && effectiveRules.unpaidBreakMinutes > 0
                      ? `${effectiveRules.unpaidBreakMinutes} min`
                      : typeof effectiveRules?.breakMinutes === "number" && effectiveRules.breakMinutes > 0
                        ? `${effectiveRules.breakMinutes} min`
                        : "Aucune (0 min)"}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-slate-500 uppercase block">Formule SSOT</span>
                  <span className="text-cyan-300 font-bold">Durée brute − Pause</span>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* FEEDBACK MESSAGES */}
      {successMsg && (
        <div
          role="status"
          className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-xs flex items-center gap-2 font-mono"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          {successMsg}
        </div>
      )}
      {errorMsg && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs flex items-center gap-2 font-mono"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          {errorMsg}
        </div>
      )}
      {loadError && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex flex-wrap items-center justify-between gap-3 font-mono"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={handleRefresh}
            className="px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 font-bold cursor-pointer"
          >
            Réessayer
          </button>
        </div>
      )}

      {/* 7 PERIOD KPI CARDS */}
      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-7 gap-3.5" data-testid="attendance-kpi-grid">
        <div className="glass p-4 rounded-2xl border border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono uppercase font-bold text-slate-400">
              Jours travaillés
            </span>
            <CalendarDays className="w-3.5 h-3.5 text-cyan-400" />
          </div>
          <div className="text-xl font-black text-slate-100 font-mono" data-testid="kpi-worked-days">
            {kpis.workedDays}
          </div>
          <p className="text-[10px] text-slate-500 font-mono">Sur la période</p>
        </div>

        <div className="glass p-4 rounded-2xl border border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono uppercase font-bold text-slate-400">
              Heures travaillées
            </span>
            <Clock className="w-3.5 h-3.5 text-emerald-400" />
          </div>
          <div className="text-xl font-black text-emerald-400 font-mono" data-testid="kpi-actual-hours">
            {formatHoursLabel(kpis.totalActualHours)}
          </div>
          <p className="text-[10px] text-slate-500 font-mono">Nettes (hors pauses)</p>
        </div>

        <div className="glass p-4 rounded-2xl border border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono uppercase font-bold text-slate-400">
              Heures prévues
            </span>
            <Calendar className="w-3.5 h-3.5 text-slate-400" />
          </div>
          <div className="text-xl font-black text-slate-200 font-mono" data-testid="kpi-planned-hours">
            {kpis.totalPlannedHours !== null ? formatHoursLabel(kpis.totalPlannedHours) : "—"}
          </div>
          <p className="text-[10px] text-slate-500 font-mono">Planning période</p>
        </div>

        <div className="glass p-4 rounded-2xl border border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono uppercase font-bold text-slate-400">
              Retards
            </span>
            <Timer className="w-3.5 h-3.5 text-amber-400" />
          </div>
          <div className="text-xl font-black text-amber-400 font-mono" data-testid="kpi-late-count">
            {kpis.lateCount}
          </div>
          <p className="text-[10px] text-amber-400/80 font-mono">
            {kpis.totalLateMinutes > 0 ? `${kpis.totalLateMinutes} min cumulées` : "0 min"}
          </p>
        </div>

        <div className="glass p-4 rounded-2xl border border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono uppercase font-bold text-slate-400">
              Absences
            </span>
            <UserX className="w-3.5 h-3.5 text-rose-400" />
          </div>
          <div className="text-xl font-black text-rose-400 font-mono" data-testid="kpi-absences">
            {kpis.unjustifiedAbsences}
          </div>
          <p className="text-[10px] text-slate-400 font-mono">
            {kpis.excusedAbsences > 0
              ? `+ ${kpis.excusedAbsences} excusée${kpis.excusedAbsences > 1 ? "s" : ""}`
              : "Non justifiées"}
          </p>
        </div>

        <div className="glass p-4 rounded-2xl border border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono uppercase font-bold text-slate-400">
              Heures sup.
            </span>
            <TrendingUp className="w-3.5 h-3.5 text-indigo-400" />
          </div>
          <div className="text-xl font-black text-indigo-400 font-mono" data-testid="kpi-overtime">
            {formatHoursLabel(kpis.overtimeHours)}
          </div>
          <p className="text-[10px] text-slate-500 font-mono">Au-delà du seuil</p>
        </div>

        <div className="glass p-4 rounded-2xl border border-slate-800 space-y-1.5 col-span-2 sm:col-span-1">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono uppercase font-bold text-slate-400">
              À vérifier
            </span>
            <AlertTriangle className="w-3.5 h-3.5 text-orange-400" />
          </div>
          <div className="text-xl font-black text-orange-400 font-mono" data-testid="kpi-incomplete">
            {kpis.incompleteOrCheckCount}
          </div>
          <p className="text-[10px] text-slate-500 font-mono">Incomplètes / signalées</p>
        </div>
      </div>

      {/* PERIOD & STATUS FILTERS */}
      <div className="glass p-5 rounded-2xl border border-slate-800 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          {/* Period presets */}
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Sélecteur de période">
            {(
              [
                { id: "TODAY", label: "Aujourd'hui" },
                { id: "THIS_WEEK", label: "Cette semaine" },
                { id: "THIS_MONTH", label: "Ce mois" },
                { id: "THIS_QUINZAINE", label: "Cette quinzaine" },
                { id: "CUSTOM", label: "Personnalisée" },
                { id: "ALL", label: "Tout l'historique" }
              ] as Array<{ id: AttendancePeriodPreset; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setPeriodPreset(opt.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-mono font-bold border transition cursor-pointer ${
                  periodPreset === opt.id
                    ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/40"
                    : "bg-slate-900/60 text-slate-400 border-slate-800 hover:text-slate-200 hover:border-slate-700"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Status Filter & Table Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filtrer par statut"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as any)}
              className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 text-xs font-mono outline-none focus:border-cyan-500"
            >
              <option value="ALL">Statut : Tous</option>
              <option value="NORMAL">Présent</option>
              <option value="IN_PROGRESS">En cours</option>
              <option value="LATE">En retard</option>
              <option value="INCOMPLETE">Incomplet</option>
              <option value="ABSENT">Absent</option>
              <option value="EXCUSED">Excusé</option>
              <option value="FLAGGED">Signalé</option>
              <option value="OVERTIME">Heures sup.</option>
              <option value="PENDING_REVIEW">En révision</option>
            </select>

            <button
              type="button"
              id="btn-toggle-attendance-table"
              onClick={() => setShowInlineHistory((prev) => !prev)}
              className="px-3.5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-700 text-xs font-mono font-bold transition flex items-center gap-1.5 cursor-pointer"
            >
              {showInlineHistory ? "Masquer le tableau" : "Afficher le tableau"}
              <ChevronRight
                className={`w-3.5 h-3.5 transition-transform ${showInlineHistory ? "rotate-90" : ""}`}
              />
            </button>

            <button
              type="button"
              id="btn-expand-attendance-modal"
              onClick={() => setShowHistoryModal(true)}
              className="px-3.5 py-1.5 rounded-xl bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 text-xs font-mono font-bold transition flex items-center gap-1.5 cursor-pointer"
            >
              <Maximize2 className="w-3.5 h-3.5" />
              Vue étendue
            </button>
          </div>
        </div>

        {/* Custom date inputs */}
        {periodPreset === "CUSTOM" && (
          <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-slate-800 text-xs font-mono">
            <label className="flex items-center gap-2 text-slate-400">
              Du
              <input
                type="date"
                value={customStartDate}
                onChange={(e) => setCustomStartDate(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 outline-none focus:border-cyan-500"
              />
            </label>
            <label className="flex items-center gap-2 text-slate-400">
              Au
              <input
                type="date"
                value={customEndDate}
                onChange={(e) => setCustomEndDate(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 outline-none focus:border-cyan-500"
              />
            </label>
          </div>
        )}
      </div>

      {/* INLINE HISTORY TABLE (DESKTOP) & CARDS (MOBILE) */}
      {showInlineHistory && (
        <div className="glass p-5 md:p-6 rounded-2xl border border-slate-800 space-y-4" data-testid="inline-attendance-history">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <Calendar className="w-4 h-4 text-cyan-400" />
              <h4 className="text-xs font-bold font-mono text-slate-200 uppercase tracking-wider">
                Historique Personnel ({filteredRows.length})
              </h4>
            </div>
            <span className="text-[11px] font-mono text-slate-500">
              Affichage {paginatedRows.length} / {filteredRows.length}
            </span>
          </div>

          {/* Desktop Table */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left font-sans text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 font-bold font-mono text-[10px] uppercase">
                  <th className="pb-3 pr-3">Date</th>
                  <th className="pb-3 pr-3">Horaire prévu</th>
                  <th className="pb-3 pr-3">Entrée</th>
                  <th className="pb-3 pr-3">Sortie</th>
                  <th className="pb-3 pr-3">Pause</th>
                  <th className="pb-3 pr-3">Travaillées</th>
                  <th className="pb-3 pr-3">Retard</th>
                  <th className="pb-3 pr-3">H. Sup.</th>
                  <th className="pb-3 pr-3">Statut</th>
                  <th className="pb-3 pr-3">Justificatif</th>
                  <th className="pb-3 text-right">Détails</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {renderTableRows(paginatedRows)}
              </tbody>
            </table>
          </div>

          {/* Mobile Responsive Cards */}
          <div className="md:hidden space-y-3" data-testid="mobile-attendance-cards">
            {loading && paginatedRows.length === 0 ? (
              <div className="space-y-3 animate-pulse">
                <div className="h-24 bg-slate-800/70 rounded-xl" />
                <div className="h-24 bg-slate-800/70 rounded-xl" />
              </div>
            ) : paginatedRows.length === 0 ? (
              <p className="py-8 text-center text-slate-400 font-mono text-xs">
                Aucun enregistrement de présence pour cette période.
              </p>
            ) : (
              paginatedRows.map(({ record, eval: ev, justification }) => {
                const isAutoClosed =
        String(record.status || "").toUpperCase() === "AUTO_CLOSED" ||
        String((record as any).checkOutSource || "").toUpperCase() === "AUTOMATIC" ||
        (record as any).autoCheckout === true;
      const statusMeta = isAutoClosed
        ? {
            label: "Sortie automatique",
            badgeClass: "bg-amber-500/15 text-amber-300 border-amber-500/35"
          }
        : STATUS_META[ev.effectiveStatus] || STATUS_META.NORMAL;
                return (
                  <div
                    key={record.id}
                    className="p-4 rounded-xl bg-slate-950/60 border border-slate-800 space-y-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-bold text-slate-100 text-xs">
                        {formatDateShortFR(record.date)}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border font-mono uppercase ${statusMeta.badgeClass}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-2 text-[11px] font-mono">
                      <div>
                        <span className="text-slate-500 block text-[9px] uppercase">Entrée</span>
                        <span className="text-cyan-400 font-bold">
                          {record.checkIn ? formatTimeShort(record.checkIn) : "—"}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500 block text-[9px] uppercase">Sortie</span>
                        <span className="text-slate-200 font-bold">
                          {record.checkOut
                            ? formatTimeShort(record.checkOut)
                            : ev.isInProgress
                              ? "En cours"
                              : "—"}
                          {ev.isOvernightShift ? " (+1j)" : ""}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500 block text-[9px] uppercase">Travaillées</span>
                        <span className="text-slate-100 font-bold">
                          {ev.isInProgress
                            ? "En cours"
                            : ev.isIncomplete || ev.isFlagged
                              ? "À vérifier"
                              : formatHoursLabel(ev.actualHours)}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-2 border-t border-slate-800/80">
                      <div>{renderJustificationCell(record, ev, justification)}</div>
                      <button
                        type="button"
                        onClick={() => setDetailRecord({ record, eval: ev, justification })}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 text-[11px] font-mono cursor-pointer"
                      >
                        <Eye className="w-3 h-3" />
                        Détails
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Pagination / Load More */}
          {(filteredRows.length > visibleCount || serverHasMore) && (
            <div className="pt-3 flex items-center justify-center gap-3 border-t border-slate-800">
              {filteredRows.length > visibleCount && (
                <button
                  type="button"
                  onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-mono font-bold cursor-pointer transition"
                >
                  Afficher plus ({filteredRows.length - visibleCount} restants)
                </button>
              )}
              {serverHasMore && serverNextCursor !== null && (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => fetchMyAttendance({ append: true, cursor: serverNextCursor })}
                  className="px-4 py-2 rounded-xl bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 text-xs font-mono font-bold cursor-pointer transition disabled:opacity-50"
                >
                  {loadingMore ? "Chargement..." : "Charger les archives serveur"}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* EXPANDED HISTORY MODAL */}
      <AnimatePresence>
        {showHistoryModal &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              className="fixed inset-0 z-[9999] bg-slate-950/80 backdrop-blur-md flex items-center justify-center p-4 overflow-hidden"
              onClick={() => setShowHistoryModal(false)}
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.96, y: 16 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: 16 }}
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-6xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
              >
                <div className="p-6 border-b border-slate-800 flex items-center justify-between bg-slate-900/60">
                  <div className="flex items-center gap-3">
                    <div className="p-2 bg-cyan-500/10 rounded-lg">
                      <Clock className="w-5 h-5 text-cyan-400" />
                    </div>
                    <div>
                      <h3 className="text-sm font-bold text-slate-100 uppercase tracking-wider">
                        Registre Personnel Complet — {periodRange.label}
                      </h3>
                      <p className="text-[11px] font-mono text-slate-400">
                        {filteredRows.length} enregistrement{filteredRows.length > 1 ? "s" : ""} • Fuseau {effectiveTimezone}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label="Fermer la vue étendue"
                    onClick={() => setShowHistoryModal(false)}
                    className="p-2 hover:bg-slate-800 rounded-xl text-slate-400 transition-colors cursor-pointer"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <div className="p-6 overflow-y-auto flex-1">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left font-sans text-xs">
                      <thead>
                        <tr className="border-b border-slate-800 text-slate-400 font-bold font-mono text-[10px] uppercase">
                          <th className="pb-3 pr-3">Date</th>
                          <th className="pb-3 pr-3">Horaire prévu</th>
                          <th className="pb-3 pr-3">Entrée</th>
                          <th className="pb-3 pr-3">Sortie</th>
                          <th className="pb-3 pr-3">Pause</th>
                          <th className="pb-3 pr-3">Travaillées</th>
                          <th className="pb-3 pr-3">Retard</th>
                          <th className="pb-3 pr-3">H. Sup.</th>
                          <th className="pb-3 pr-3">Statut</th>
                          <th className="pb-3 pr-3">Justificatif</th>
                          <th className="pb-3 text-right">Détails</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {renderTableRows(filteredRows)}
                      </tbody>
                    </table>
                  </div>
                </div>
              </motion.div>
            </div>,
            document.body
          )}
      </AnimatePresence>

      {/* DAY DETAIL MODAL */}
      <AnimatePresence>
        {detailRecord &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              className="fixed inset-0 z-[10000] bg-slate-950/80 backdrop-blur-md flex items-center justify-center p-4 overflow-hidden"
              onClick={() => setDetailRecord(null)}
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 16 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 16 }}
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-lg bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl overflow-hidden text-slate-200"
                data-testid="day-detail-modal"
              >
                <div className="p-5 border-b border-slate-800 flex items-center justify-between">
                  <div>
                    <h4 className="font-bold text-sm text-slate-100">
                      Détail de la journée — {formatDateShortFR(detailRecord.record.date)}
                    </h4>
                    <p className="text-[11px] font-mono text-slate-400">
                      Réf. {detailRecord.record.id}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label="Fermer le détail"
                    onClick={() => setDetailRecord(null)}
                    className="p-2 hover:bg-slate-800 rounded-xl text-slate-400 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="p-5 space-y-4 text-xs font-mono max-h-[75vh] overflow-y-auto">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400">Statut effectif</span>
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border uppercase ${
                        (STATUS_META[detailRecord.eval.effectiveStatus] || STATUS_META.NORMAL).badgeClass
                      }`}
                    >
                      {(STATUS_META[detailRecord.eval.effectiveStatus] || STATUS_META.NORMAL).label}
                    </span>
                  </div>

                  {/* Times & Method */}
                  <div className="p-3.5 rounded-2xl bg-slate-950/70 border border-slate-800 grid grid-cols-2 gap-3">
                    <div>
                      <span className="text-[10px] text-slate-500 uppercase block">Entrée</span>
                      <span className="text-cyan-400 font-bold">
                        {detailRecord.record.checkIn || "—"}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-500 uppercase block">Sortie</span>
                      <span className="text-slate-100 font-bold">
                        {detailRecord.record.checkOut ||
                          (detailRecord.eval.isInProgress ? "En cours" : "Manquante")}
                        {detailRecord.eval.isOvernightShift ? " (+1j)" : ""}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-500 uppercase block">Horaire prévu</span>
                      <span className="text-slate-200">
                        {detailRecord.record.scheduledStartTime && detailRecord.record.scheduledEndTime
                          ? `${detailRecord.record.scheduledStartTime} – ${detailRecord.record.scheduledEndTime}`
                          : detailRecord.eval.plannedHours !== null
                            ? formatHoursLabel(detailRecord.eval.plannedHours)
                            : "Non disponible"}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-500 uppercase block">Méthode</span>
                      <span className="text-slate-200">
                        {detailRecord.record.offlineCaptured
                          ? "Hors-ligne (synchronisé)"
                          : METHOD_LABELS[String(detailRecord.record.method || "").toUpperCase()] ||
                            (detailRecord.record.overrideReason ? "Dérogation RH" : "Pointage standard")}
                      </span>
                    </div>
                  </div>

                  {/* Calculation breakdown */}
                  <div className="p-3.5 rounded-2xl bg-slate-950/70 border border-slate-800 space-y-2">
                    <span className="text-[10px] text-cyan-400 uppercase font-bold block">
                      Décomposition du calcul
                    </span>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Durée brute</span>
                      <span>
                        {detailRecord.eval.grossHours !== null
                          ? formatHoursLabel(detailRecord.eval.grossHours)
                          : "—"}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Pause non payée déduite</span>
                      <span>
                        {detailRecord.eval.breakMinutes > 0
                          ? `− ${detailRecord.eval.breakMinutes} min`
                          : "0 min"}
                      </span>
                    </div>
                    <div className="flex justify-between border-t border-slate-800 pt-2 font-bold text-slate-100">
                      <span>Heures travaillées nettes</span>
                      <span>{formatHoursLabel(detailRecord.eval.actualHours)}</span>
                    </div>
                    <div className="flex justify-between text-emerald-400">
                      <span>Heures retenues paie</span>
                      <span>{formatHoursLabel(detailRecord.eval.paidHours)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Retard / Départ anticipé</span>
                      <span>
                        {formatMinutesLabel(detailRecord.eval.lateMinutes)} /{" "}
                        {formatMinutesLabel(detailRecord.eval.earlyDepartureMinutes)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Heures supplémentaires</span>
                      <span className="text-indigo-400">
                        {formatMinutesLabel(detailRecord.eval.overtimeMinutes)}
                      </span>
                    </div>
                  </div>

                  {/* Auto-checkout transparency notice */}
                  {(String(detailRecord.record.status || "").toUpperCase() === "AUTO_CLOSED" ||
                    String((detailRecord.record as any).checkOutSource || "").toUpperCase() === "AUTOMATIC" ||
                    (detailRecord.record as any).autoCheckout === true) && (
                    <div className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/30 space-y-1.5">
                      <span className="text-[10px] text-amber-300 uppercase font-bold block">
                        Sortie automatique — Check-out oublié
                      </span>
                      <p className="text-slate-200 font-sans text-xs">
                        Votre départ n'a pas été pointé. Une sortie automatique a été enregistrée à{" "}
                        <span className="font-mono font-bold text-amber-200">
                          {detailRecord.record.checkOutDate ? `${formatDateOnlyFR(detailRecord.record.checkOutDate)} ` : ""}
                          {detailRecord.record.checkOut || "—"}
                        </span>
                        .
                      </p>
                      <p className="text-[11px] text-amber-200/80 font-sans">
                        Règle appliquée :{" "}
                        {(detailRecord.record as any).autoCheckoutRule === "EMPLOYEE_SCHEDULE"
                          ? "Planning de l'employé"
                          : "Règle par défaut (check-in + 8 heures)"}
                        {(detailRecord.record as any).autoClosedExecutedAt
                          ? ` · Traité le ${new Date((detailRecord.record as any).autoClosedExecutedAt).toLocaleString("fr-FR")}`
                          : ""}
                      </p>
                    </div>
                  )}

                  {/* Override or Flag reason */}
                  {(detailRecord.record.overrideReason || detailRecord.record.flaggedReason) && (
                    <div className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/25 space-y-1">
                      <span className="text-[10px] text-amber-400 uppercase font-bold block">
                        Note superviseur / système
                      </span>
                      <p className="text-slate-200 font-sans">
                        {detailRecord.record.overrideReason || detailRecord.record.flaggedReason}
                      </p>
                    </div>
                  )}

                  {/* Justification info */}
                  {detailRecord.justification && (
                    <div className="p-3.5 rounded-2xl bg-slate-950/70 border border-slate-800 space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] text-slate-400 uppercase font-bold">
                          Justificatif soumis
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                            JUSTIFICATION_STATUS_META[detailRecord.justification.status].className
                          }`}
                        >
                          {JUSTIFICATION_STATUS_META[detailRecord.justification.status].label}
                        </span>
                      </div>
                      <p className="text-slate-200 font-sans">{detailRecord.justification.note}</p>
                      {detailRecord.justification.reviewNote && (
                        <p className="text-slate-400 font-sans text-[11px] pt-1 border-t border-slate-800">
                          Réponse RH : {detailRecord.justification.reviewNote}
                        </p>
                      )}
                    </div>
                  )}

                  {detailRecord.record.updatedAt && (
                    <p className="text-[10px] text-slate-500 text-right">
                      Dernière mise à jour : {new Date(detailRecord.record.updatedAt).toLocaleString("fr-FR")}
                    </p>
                  )}
                </div>
              </motion.div>
            </div>,
            document.body
          )}
      </AnimatePresence>

      {/* JUSTIFICATION MODAL */}
      <AnimatePresence>
        {showJustificationModal &&
          selectedRecord &&
          typeof document !== "undefined" &&
          createPortal(
            <div className="fixed inset-0 z-[10000] bg-slate-950/80 backdrop-blur-md flex items-center justify-center p-4 overflow-hidden">
              <motion.div
                initial={{ scale: 0.95, opacity: 0, y: 16 }}
                animate={{ scale: 1, opacity: 1, y: 0 }}
                exit={{ scale: 0.95, opacity: 0, y: 16 }}
                className="bg-slate-900 border border-slate-800 p-6 rounded-3xl max-w-md w-full space-y-4 text-slate-200 shadow-2xl"
              >
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-sm uppercase tracking-tight text-slate-100 flex items-center gap-2">
                    <FileText className="w-4 h-4 text-amber-400" />
                    Soumettre un Justificatif
                  </h4>
                  <button
                    type="button"
                    aria-label="Fermer"
                    onClick={() => setShowJustificationModal(false)}
                    className="p-1.5 hover:bg-slate-800 rounded-lg text-slate-400 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <form onSubmit={handleSubmitJustification} className="space-y-4 font-sans text-xs">
                  <div>
                    <label className="text-[10px] font-mono text-slate-400 uppercase font-bold block mb-1.5">
                      Pointage Concerné
                    </label>
                    <div className="p-3 rounded-2xl bg-slate-950 border border-slate-800 text-slate-300 font-mono text-[11px] flex justify-between items-center">
                      <span className="text-amber-400 font-black">
                        {formatDateShortFR(selectedRecord.date)}
                      </span>
                      <span className="text-slate-400">
                        Entrée : {selectedRecord.checkIn ? formatTimeShort(selectedRecord.checkIn) : "—"}
                      </span>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="justification-note-input"
                      className="text-[10px] font-mono text-slate-400 uppercase font-bold block mb-1.5"
                    >
                      Explication / Motif
                    </label>
                    <textarea
                      id="justification-note-input"
                      value={justificationNote}
                      onChange={(e) => setJustificationNote(e.target.value)}
                      rows={4}
                      required
                      minLength={3}
                      maxLength={1000}
                      placeholder="Expliquez la raison du retard, de l'absence ou du pointage incomplet..."
                      className="w-full p-3 rounded-2xl bg-slate-950 border border-slate-800 text-slate-200 outline-none focus:border-amber-500 transition-colors text-xs"
                    />
                  </div>

                  <div className="pt-2 flex flex-col gap-2">
                    <button
                      type="submit"
                      disabled={sending}
                      className="w-full py-3 bg-amber-600 hover:bg-amber-500 text-white rounded-2xl text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 transition-all shadow-lg"
                    >
                      <Send className="w-4 h-4" />
                      {sending ? "Envoi en cours..." : "Soumettre le justificatif"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowJustificationModal(false)}
                      className="w-full py-3 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-2xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer"
                    >
                      Annuler
                    </button>
                  </div>
                </form>
              </motion.div>
            </div>,
            document.body
          )}
      </AnimatePresence>
    </div>
  );
};
