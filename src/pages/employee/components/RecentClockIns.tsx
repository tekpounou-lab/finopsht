import React from "react";
import { History, CheckCircle2, XCircle, AlertCircle, RefreshCw, Clock } from "lucide-react";
import { AttendanceRecord } from "../../../types";
import {
  evaluateAttendanceRecordForDisplay,
  formatDateOnlyFR,
  type CanonicalAttendanceStatus,
} from "../../../domains/attendance/attendanceCalculator";
import { getTodayInBusinessTimezone } from "../../../domains/attendance/manualOverrideCalculator";

interface RecentClockInsProps {
  records: AttendanceRecord[];
  employeeId: string;
  tw: any;
}

const STATUS_LABEL_FR: Record<CanonicalAttendanceStatus, string> = {
  NORMAL: "Normal",
  LATE: "En retard",
  OVERTIME: "Heures sup.",
  IN_PROGRESS: "En cours",
  INCOMPLETE: "Incomplet",
  ABSENT: "Absent",
  EXCUSED: "Justifié",
  FLAGGED: "Anomalie",
  PENDING_REVIEW: "En révision",
};

export const RecentClockIns: React.FC<RecentClockInsProps> = ({
  records,
  employeeId,
  tw,
}) => {
  const employeeRecords = records
    .filter((r) => r.employeeId === employeeId)
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
    .slice(0, 8);

  const getStatusIcon = (status: CanonicalAttendanceStatus) => {
    switch (status) {
      case "NORMAL":
      case "OVERTIME":
      case "EXCUSED":
        return <CheckCircle2 className="w-4 h-4 text-emerald-400" />;
      case "IN_PROGRESS":
        return <Clock className="w-4 h-4 text-cyan-400" />;
      case "ABSENT":
      case "FLAGGED":
      case "INCOMPLETE":
        return <XCircle className="w-4 h-4 text-rose-400" />;
      case "PENDING_REVIEW":
        return <RefreshCw className="w-4 h-4 text-amber-400" />;
      default:
        return <AlertCircle className="w-4 h-4 text-amber-400" />;
    }
  };

  const getStatusBadge = (status: CanonicalAttendanceStatus) => {
    switch (status) {
      case "NORMAL":
        return "bg-emerald-500/10 border-emerald-500/20 text-emerald-400";
      case "OVERTIME":
      case "IN_PROGRESS":
        return "bg-cyan-500/10 border-cyan-500/20 text-cyan-400";
      case "EXCUSED":
        return "bg-indigo-500/10 border-indigo-500/20 text-indigo-300";
      case "LATE":
      case "PENDING_REVIEW":
        return "bg-amber-500/10 border-amber-500/20 text-amber-400";
      case "ABSENT":
      case "FLAGGED":
      case "INCOMPLETE":
        return "bg-rose-500/10 border-rose-500/20 text-rose-400";
      default:
        return "bg-slate-500/10 border-slate-500/20 text-slate-400";
    }
  };

  return (
    <div className="p-5 rounded-2xl bg-slate-900/60 border border-slate-800/80 flex flex-col h-full" id="workspace-clockins-ledger">
      <h3 className="text-xs font-black font-mono text-slate-400 uppercase tracking-widest flex items-center gap-1.5 mb-4 pb-2 border-b border-slate-800/50">
        <History className="w-4.5 h-4.5 text-cyan-400" />
        {tw.pointagesRecents || "REGISTRE DE VOS POINTAGES RÉCENTS"}
      </h3>

      {employeeRecords.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center p-6 bg-slate-950/40 border border-dashed border-slate-800/60 rounded-2xl">
          <p className="text-[10px] font-mono text-slate-500 uppercase tracking-widest">
            {tw.emptyPresence || "Aucun pointage enregistré"}
          </p>
        </div>
      ) : (
        <div className="flex-1 overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/50 text-[9px] font-mono text-slate-500 uppercase tracking-wider">
                <th className="py-2.5 font-bold">{tw.dateCol || "Date"}</th>
                <th className="py-2.5 font-bold">{tw.entree || "Entrée"}</th>
                <th className="py-2.5 font-bold">{tw.sortie || "Sortie"}</th>
                <th className="py-2.5 font-bold">{tw.heuresEffectives || "Durée"}</th>
                <th className="py-2.5 font-bold text-right">{tw.statusCol || "Statut"}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/40 text-[11px] font-mono text-slate-300">
              {(() => {
                const todayStr = getTodayInBusinessTimezone();
                return employeeRecords.map((r) => {
                  const ev = evaluateAttendanceRecordForDisplay(r, todayStr);
                  return (
                  <tr key={r.id} className="hover:bg-slate-950/40 transition-colors">
                    <td className="py-3 font-bold text-slate-200">
                      {formatDateOnlyFR(r.date)}
                    </td>
                    <td className="py-3 text-emerald-400 font-bold">{r.checkIn || "--:--"}</td>
                    <td className="py-3 text-cyan-400 font-bold">{r.checkOut || "--:--"}</td>
                    <td className="py-3 text-slate-400">
                      {ev.actualHours > 0 ? `${ev.actualHours.toFixed(1)} h` : "--"}
                    </td>
                    <td className="py-3 text-right">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[8px] font-black tracking-widest uppercase ${getStatusBadge(
                          ev.effectiveStatus
                        )}`}
                      >
                        {getStatusIcon(ev.effectiveStatus)}
                        {STATUS_LABEL_FR[ev.effectiveStatus] || ev.effectiveStatus}
                      </span>
                    </td>
                  </tr>
                  );
                });
              })()}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
