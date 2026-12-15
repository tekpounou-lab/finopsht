import React from "react";
import { Clock, Wallet, FileText, CheckCircle2 } from "lucide-react";
import { Employee, EmployeeContract } from "../../../types";
import { EmployeeScorecard } from "../../../domains/analytics/types";

interface MetricsCardsProps {
  employee: Employee;
  scorecard?: Partial<EmployeeScorecard> | any;
  contract?: EmployeeContract;
  tw: any;
}

const parseTimestampMs = (raw: any): number => {
  if (!raw) return 0;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw?.toDate === "function") return raw.toDate().getTime();
  if (typeof raw?.seconds === "number") return raw.seconds * 1000;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
};

const pickFiniteNumber = (...candidates: any[]): number | undefined => {
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "string" && val.trim() !== "") {
      const n = Number(val);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
};

export const MetricsCards: React.FC<MetricsCardsProps> = ({
  employee,
  scorecard,
  contract,
  tw,
}) => {
  const attendanceRate: number | null = scorecard ? (scorecard.attendanceConsistencyScore ?? null) : null;
  const latenessRate = scorecard ? (Number(scorecard.latenessScore) || 0) : 0;
  const totalHoursWorked = scorecard ? (Number(scorecard.totalHours) || 0) : 0;

  const now = new Date();
  const fallbackMonthLabel = now
    .toLocaleDateString("fr-FR", { month: "long", year: "numeric" })
    .toUpperCase();
  const fallbackDayLabel = now.toLocaleDateString("fr-FR", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });

  const isActiveContract = Boolean(
    contract && String((contract as any).status || "active").toLowerCase() !== "terminated"
  );
  const contractTs = isActiveContract
    ? parseTimestampMs(
        (contract as any)?.updatedAt ||
          (contract as any)?.updated_at ||
          contract?.generatedAt ||
          (contract as any)?.createdAt
      )
    : 0;
  const employeeTs = parseTimestampMs(
    (employee as any)?.updatedAt || (employee as any)?.updated_at || (employee as any)?.createdAt
  );
  const preferContract = isActiveContract && (contractTs === 0 || contractTs >= employeeTs - 1000);

  const contractSalary = isActiveContract
    ? pickFiniteNumber(
        contract?.salaryBaseHtg,
        (contract as any)?.salary_base_htg,
        (contract as any)?.baseSalary,
        (contract as any)?.base_salary
      )
    : undefined;
  const employeeSalary = pickFiniteNumber(
    employee.baseSalary,
    employee.salaryBaseHtg,
    (employee as any).salary_base_htg,
    (employee as any).base_salary,
    typeof (employee as any).base_salary_cents === "number"
      ? (employee as any).base_salary_cents / 100
      : undefined
  );

  const resolvedBaseSalary = preferContract
    ? (contractSalary ?? employeeSalary ?? 0)
    : (employeeSalary ?? contractSalary ?? 0);

  const resolvedPaymentModel = String(
    (preferContract
      ? contract?.payRegime || employee.paymentModel || employee.payRegime
      : employee.paymentModel || employee.payRegime || contract?.payRegime) || "FIXE"
  ).toUpperCase();

  const resolvedContractType = String(
    (preferContract
      ? contract?.contractType || employee.contractType
      : employee.contractType || contract?.contractType) || "cdi"
  ).toUpperCase();

  const resolvedCurrency = String(
    scorecard?.currency ||
      (isActiveContract ? (contract as any)?.currency : undefined) ||
      (employee as any)?.currency ||
      "HTG"
  )
    .trim()
    .toUpperCase() || "HTG";

  const resolvedCommissions = scorecard ? Number(scorecard.commissions) || 0 : 0;

  // Format currency
  const formatCurrency = (amount: number) => {
    try {
      return new Intl.NumberFormat("fr-HT", {
        style: "currency",
        currency: resolvedCurrency,
        maximumFractionDigits: 0,
      }).format(amount);
    } catch {
      return new Intl.NumberFormat("fr-HT", {
        style: "currency",
        currency: "HTG",
        maximumFractionDigits: 0,
      }).format(amount);
    }
  };

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-8" id="workspace-metrics-grid">
      {/* CARD 1: Centralized Timesheet KPIs */}
      <div className="p-6 rounded-[2rem] bg-slate-900/30 border border-slate-800/40 flex flex-col justify-between hover:bg-slate-900/50 transition-all duration-300">
        <div>
          <div className="flex items-center justify-between pb-4 border-b border-slate-900 mb-4">
            <h3 className="text-[10px] font-black font-mono text-slate-500 uppercase tracking-[0.2em] flex items-center gap-2">
              <Clock className="w-4 h-4 text-cyan-500" />
              {tw.kpiPresenceTitle || "PRÉSENCE (MOIS EN COURS)"}
            </h3>
            {scorecard?.underperformanceSignal ? (
              <span className="text-[8px] font-mono px-2 py-0.5 bg-rose-500/10 text-rose-400 rounded-lg border border-rose-500/20 font-black tracking-widest">
                ⚠️ ALERTE
              </span>
            ) : (
              <span className="text-[8px] font-mono px-2 py-0.5 bg-emerald-500/10 text-emerald-400 rounded-lg border border-emerald-500/20 font-black tracking-widest">
                ● {scorecard?.currentMonthLabel || fallbackMonthLabel}
              </span>
            )}
          </div>
          
          <div className="flex items-baseline gap-1">
            <span className="text-4xl font-black font-mono tracking-tighter text-slate-100 tabular-nums">
              {attendanceRate !== null ? `${attendanceRate.toFixed(1)}%` : "N/D"}
            </span>
            <span className="text-xs font-mono text-slate-500 ml-2">assiduité mois</span>
          </div>

          <div className="mt-6 space-y-3">
            <div className="flex justify-between items-center text-[11px] font-bold">
              <span className="text-slate-500 uppercase tracking-widest">{tw.heuresValidees || "Heures ce mois"}</span>
              <span className="text-slate-200 font-mono tabular-nums">{totalHoursWorked.toFixed(1)}h</span>
            </div>
            <div className="flex justify-between items-center text-[11px] font-bold">
              <span className="text-slate-500 uppercase tracking-widest">{tw.scorePonctualite || "Taux Retard"}</span>
              <span className="text-rose-400 font-mono tabular-nums">{latenessRate.toFixed(1)}%</span>
            </div>
          </div>
        </div>
        
        <div className="mt-8 pt-4 border-t border-slate-900">
          <p className="text-[10px] font-mono text-slate-500 leading-tight">
            Mis à jour au {scorecard?.currentDayLabel || fallbackDayLabel} • SSOT Engine
          </p>
        </div>
      </div>

      {/* CARD 2: Base Salary Estimation & Compensation Type */}
      <div className="p-6 rounded-[2rem] bg-slate-900/30 border border-slate-800/40 flex flex-col justify-between hover:bg-slate-900/50 transition-all duration-300">
        <div>
          <div className="flex items-center justify-between pb-4 border-b border-slate-900 mb-4">
            <h3 className="text-[10px] font-black font-mono text-slate-500 uppercase tracking-[0.2em] flex items-center gap-2">
              <Wallet className="w-4 h-4 text-cyan-500" />
              {tw.kpiSalairesTitle || "COMPENSATION"}
            </h3>
            <span className="text-[8px] font-mono px-2 py-0.5 bg-cyan-500/10 text-cyan-400 rounded-lg border border-cyan-500/20 font-black tracking-widest uppercase">
              {resolvedPaymentModel}
            </span>
          </div>

          <div className="flex items-baseline gap-2">
            <span className="text-4xl font-black font-mono tracking-tighter text-slate-100 tabular-nums">
              {formatCurrency(resolvedBaseSalary)}
            </span>
          </div>

          <div className="mt-6 space-y-3">
            <div className="flex justify-between items-center text-[11px] font-bold">
              <span className="text-slate-500 uppercase tracking-widest">{tw.commsEarned || "Commissions"}</span>
              <span className="text-emerald-400 font-mono tabular-nums">
                {formatCurrency(resolvedCommissions)}
              </span>
            </div>
            <div className="flex justify-between items-center text-[11px] font-bold">
              <span className="text-slate-500 uppercase tracking-widest">{tw.modePaye || "Régime"}</span>
              <span className="text-slate-200 uppercase tracking-tighter">{resolvedContractType}</span>
            </div>
          </div>
        </div>

        <div className="mt-8 pt-4 border-t border-slate-900">
          <p className="text-[10px] font-mono text-slate-500 leading-tight">
            {tw.disclaimerCns || "Soumis aux prélèvements fiscaux légaux."}
          </p>
        </div>
      </div>

      {/* CARD 3: Active CDI Specs & Contract Specs */}
      <div className="p-6 rounded-[2rem] bg-slate-900/30 border border-slate-800/40 flex flex-col justify-between hover:bg-slate-900/50 transition-all duration-300">
        <div>
          <div className="flex items-center justify-between pb-4 border-b border-slate-900 mb-4">
            <h3 className="text-[10px] font-black font-mono text-slate-500 uppercase tracking-[0.2em] flex items-center gap-2">
              <FileText className="w-4 h-4 text-cyan-500" />
              {tw.kpiSpecsContractTitle || "REGULATORY"}
            </h3>
            <span className="text-[8px] font-mono px-2 py-0.5 bg-amber-500/10 text-amber-400 rounded-lg border border-amber-500/20 font-black tracking-widest uppercase">
              ACTIF
            </span>
          </div>

          <div className="space-y-4 mt-2">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <p className="text-[11px] font-black text-slate-200 uppercase tracking-tight">
                  {tw.contractCd || "CONTRAT VALIDÉ"}
                </p>
                <p className="text-[10px] font-mono text-slate-500 mt-0.5 uppercase tracking-tighter">
                  {tw.deedSigned || "Contresigné électroniquement."}
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <p className="text-[11px] font-black text-slate-200 uppercase tracking-tight">
                  {tw.filiationCdr || "AFFILIATION CNSS"}
                </p>
                <p className="text-[10px] font-mono text-slate-500 mt-0.5 uppercase tracking-tighter">
                  {tw.secuActive || "Couverture santé nominale."}
                </p>
              </div>
            </div>
          </div>
        </div>

        <div className="mt-8 pt-4 border-t border-slate-900">
          <p className="text-[10px] font-mono text-slate-500 leading-tight">
            {tw.disclaimerContract || "Contrat archivé et opposable."}
          </p>
        </div>
      </div>
    </div>
  );
};
