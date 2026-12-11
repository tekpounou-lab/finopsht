import {
  Employee,
  LedgerTransaction,
  AttendanceRecord,
  PayrollRecord,
  Department,
  Branch,
  EmployeeDepartmentActivity,
  EmployeeContract,
  PayrollCycle,
} from "../../../types";
import {
  EmployeeProfitabilityRecord,
  DepartmentProfitabilityRecord,
  WorkforceRankings,
  WorkforceAdvisorInsight,
  WorkforceAdvisorRecommendation,
  WorkforceExecutiveSummary,
  WorkforceProfitabilitySnapshot,
} from "../types/workforceProfitability";
import { filterOperationalEmployees } from "../../../services/workforce/EmployeeEligibilityService";
import { RevenueAttributionService } from "../../../services/RevenueAttributionService";
import { TaxPolicyEngine } from "../../../services/payroll/TaxPolicyEngine";
import { ReferenceResolver } from "../../../services/ReferenceResolver";
import { CommissionEngine } from "../../../services/CommissionEngine";
import { AnalyticsEngine, DateRange, resolveEmployeeContractualHours } from "./AnalyticsEngine";
import { NormalizationContext, NormalizedAmountResolver } from "../utils/NormalizedAmountResolver";
import { toDateOnly } from "../../../utils/dateNormalization";

export class WorkforceProfitabilityEngine {
  /**
   * Generates complete Workforce Profitability Intelligence from raw ERP data.
   * Runs deterministically and attaches metrics directly to the Analytics Snapshot.
   */
  static generateWorkforceProfitabilitySnapshot(
    businessId: string,
    period: string,
    employees: Employee[],
    transactions: LedgerTransaction[],
    attendanceLogs: AttendanceRecord[],
    payrollRecords: PayrollRecord[],
    departments: Department[],
    branches: Branch[],
    activities?: EmployeeDepartmentActivity[],
    startDate?: string,
    endDate?: string,
    businessSettings?: any,
    normalizationContext?: any,
    contracts?: EmployeeContract[],
    payrollCycles?: PayrollCycle[],
    accountingMode: "CASH" | "ACCRUAL" = "ACCRUAL"
  ): WorkforceProfitabilitySnapshot {
    const safeEmployees = employees || [];
    const safeTransactions = transactions || [];
    const safeAttendance = attendanceLogs || [];
    const safePayroll = payrollRecords || [];
    const safeDepts = departments || [];
    const safeBranches = branches || [];
    const safeActivities = activities || [];
    const safeContracts = contracts || [];
    const isCashMode = accountingMode === "CASH";

    const cycleMap = new Map<string, PayrollCycle>();
    (payrollCycles || []).forEach((c) => {
      if (c?.id) cycleMap.set(c.id, c);
    });
    const prorationRange: DateRange | undefined =
      startDate && endDate ? { startDate, endDate } : undefined;

    const isSocialTaxEnabled = TaxPolicyEngine.isSocialTaxEnabled(businessSettings);

    const matchesBusiness = (item: any) => {
      if (!businessId) return true;
      const bId = item?.business_id || item?.businessId;
      return !bId || bId === businessId;
    };

    const holidaysList = businessSettings?.holidays || businessSettings?.business_settings?.holidays;

    const matchedEmps = filterOperationalEmployees(safeEmployees.filter((e) => matchesBusiness(e)));
    const businessEmployees = matchedEmps.length > 0 ? matchedEmps : filterOperationalEmployees(safeEmployees);

    const matchedDepts = safeDepts.filter((d) => matchesBusiness(d));
    const businessDepts = matchedDepts.length > 0 ? matchedDepts : safeDepts;

    const matchedBranches = safeBranches.filter((b) => matchesBusiness(b));
    const businessBranches = matchedBranches.length > 0 ? matchedBranches : safeBranches;

    const extractTimestampDate = (raw: any): Date | null => {
      if (!raw) return null;
      if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
      if (typeof raw?.toDate === "function") {
        const d = raw.toDate();
        return d instanceof Date && !isNaN(d.getTime()) ? d : null;
      }
      if (typeof raw === "object" && typeof raw.seconds === "number") {
        const d = new Date(raw.seconds * 1000);
        return isNaN(d.getTime()) ? null : d;
      }
      if (typeof raw === "object" && raw.timestamp) {
        const d = new Date(raw.timestamp);
        return isNaN(d.getTime()) ? null : d;
      }
      if (typeof raw === "string") {
        const d = new Date(raw);
        return isNaN(d.getTime()) ? null : d;
      }
      return null;
    };

    const extractTimeOnlyStr = (raw: any): string => {
      if (!raw) return "";
      if (typeof raw === "string") return raw.includes("T") ? raw.split("T").pop() || "" : raw;
      if (typeof raw === "object") {
        const nested = raw.deviceTime ?? raw.time ?? raw.timestamp;
        if (typeof nested === "string") return nested.includes("T") ? nested.split("T").pop() || "" : nested;
      }
      return "";
    };

    // 1. Calculate Employee Profitability Records
    const employeeRecords: EmployeeProfitabilityRecord[] = businessEmployees.map((emp) => {
      const dept = ReferenceResolver.resolveDepartment(
        businessDepts,
        emp.departmentId || (emp as any).department_id || (emp as any).departmentName
      );
      const branch = ReferenceResolver.resolveBranch(
        businessBranches,
        emp.branchId || (emp as any).branch_id || (emp as any).branchName
      );

      const deptName = dept?.name || (emp as any).departmentName || "Général / Non Assigné";
      const branchName = branch?.name || (emp as any).branchName || "Siège Principal";

      const empIdCandidates = new Set(
        [
          emp.id,
          (emp as any).employee_id,
          (emp as any).firebase_uid,
          (emp as any).uid,
          (emp as any).user_uid,
        ]
          .filter(Boolean)
          .map(String)
      );
      const empEmail = emp.email ? emp.email.toLowerCase().trim() : "";

      const matchesEmpRecord = (rec: any, extraIdFields: any[] = []): boolean => {
        const ids = [
          rec?.employeeId,
          rec?.employee_id,
          rec?.employeeUid,
          rec?.employee_uid,
          rec?.userId,
          ...extraIdFields,
        ]
          .filter(Boolean)
          .map(String);
        if (ids.some((id) => empIdCandidates.has(id))) return true;
        if (!empEmail) return false;
        const recEmail = (
          rec?.employee_email ||
          rec?.employeeEmail ||
          rec?.email ||
          rec?.courriel ||
          ""
        )
          .toString()
          .toLowerCase()
          .trim();
        return Boolean(recEmail && recEmail === empEmail);
      };

      const empAttendance = safeAttendance.filter((a) => matchesEmpRecord(a));
      const empTxs = safeTransactions.filter((t: any) => {
        if (!matchesBusiness(t)) return false;
        const st = String(t.status || "").toUpperCase();
        if (st === "REVERSED" || st === "VOID" || st === "CANCELLED") return false;
        return matchesEmpRecord(t, [t.tellerId, t.cashierId, t.sellerId]);
      });
      const empPayrolls = safePayroll.filter((p: any) => {
        if (p?.isExcluded) return false;
        const st = String(p?.status || "").toUpperCase();
        if (st === "CANCELLED" || st === "VOID" || st === "REJECTED") return false;
        return matchesEmpRecord(p);
      });
      const activeEmpPayrolls = isCashMode
        ? empPayrolls.filter((p: any) => AnalyticsEngine.isPayrollCashDisbursed(p, cycleMap))
        : empPayrolls;
      const empActivities = safeActivities.filter(
        (a: any) =>
          matchesBusiness(a) &&
          empIdCandidates.has(String(a.employee_id || a.employeeId || ""))
      );

      // Financial Calculation - Sum across valid payroll records in period with proration
      let monthlySalary = 0;
      let employerContributions = 0;
      let commissions = 0;
      let allowances = 0;
      let salesFromPayroll = 0;
      let payrollHours = 0;

      if (activeEmpPayrolls.length > 0) {
        activeEmpPayrolls.forEach((p: any) => {
          const factor = prorationRange
            ? AnalyticsEngine.getRecordProrationFactor(p, prorationRange, cycleMap)
            : 1;
          if (factor <= 0) return;

          const isAlreadyHtg = p.grossSalaryHtg !== undefined && p.grossSalaryHtg !== null;
          const rawGross =
            p.grossSalaryHtg ??
            (p.gross_salary_cents !== undefined && p.gross_salary_cents !== null
              ? p.gross_salary_cents / 100
              : undefined) ??
            p.grossSalary ??
            p.gross ??
            p.baseSalary ??
            0;
          const currency = isAlreadyHtg
            ? "HTG"
            : p.currency || p.currency_code || p.currencyCode || "HTG";
          const paymentDate =
            p.paidAt ||
            p.paymentDate ||
            p.effectiveAccountingDate ||
            p.created_at ||
            p.createdAt;
          const normDate = toDateOnly(paymentDate);
          const explicitRate = p.exchange_rate ?? p.exchangeRate;

          const normalizedGross =
            normalizationContext && rawGross !== 0 && currency.toUpperCase() !== "HTG"
              ? NormalizedAmountResolver.resolveToHTG(
                  rawGross,
                  currency,
                  normDate,
                  normalizationContext,
                  "BRH",
                  explicitRate
                )
              : rawGross;

          monthlySalary += normalizedGross * factor;

          let employerTaxes = 0;
          if (isSocialTaxEnabled) {
            if (p.employer_contributions_cents !== undefined && p.employer_contributions_cents !== null) {
              employerTaxes = p.employer_contributions_cents / 100;
            } else {
              const erCnss =
                (p.cnss_employer_cents ? p.cnss_employer_cents / 100 : 0) ||
                p.onaEmployer ||
                p.cnssDeduction ||
                0;
              const erOfatma =
                (p.ofatma_employer_cents ? p.ofatma_employer_cents / 100 : 0) ||
                (p.cns_employer_cents ? p.cns_employer_cents / 100 : 0) ||
                p.ofatmaEmployer ||
                p.cnsDeduction ||
                0;
              employerTaxes = erCnss + erOfatma;
            }
          }

          const taxCurrency =
            p.employerContributionsHtg !== undefined
              ? "HTG"
              : p.currency || p.currency_code || p.currencyCode || "HTG";
          const normalizedEmployerTaxes =
            normalizationContext && employerTaxes !== 0 && taxCurrency.toUpperCase() !== "HTG"
              ? NormalizedAmountResolver.resolveToHTG(
                  employerTaxes,
                  taxCurrency,
                  normDate,
                  normalizationContext,
                  "BRH",
                  explicitRate
                )
              : employerTaxes;

          employerContributions += normalizedEmployerTaxes * factor;

          const isCommHtg = p.commissionHtg !== undefined && p.commissionHtg !== null;
          const rawCommissions =
            p.commissionHtg ??
            (p.commissions !== undefined
              ? p.commissions
              : p.commission_cents
              ? p.commission_cents / 100
              : 0);
          const commCurrency = isCommHtg ? "HTG" : currency;
          const normalizedCommissions =
            normalizationContext && rawCommissions !== 0 && commCurrency.toUpperCase() !== "HTG"
              ? NormalizedAmountResolver.resolveToHTG(
                  rawCommissions,
                  commCurrency,
                  normDate,
                  normalizationContext,
                  "BRH",
                  explicitRate
                )
              : rawCommissions;
          commissions += normalizedCommissions * factor;

          const isAllowHtg = p.allowancesHtg !== undefined && p.allowancesHtg !== null;
          const rawAllowances =
            p.allowancesHtg ??
            (p.allowances_cents
              ? p.allowances_cents / 100
              : p.primes || p.overtimePayout || 0);
          const allowCurrency = isAllowHtg ? "HTG" : currency;
          const normalizedAllowances =
            normalizationContext && rawAllowances !== 0 && allowCurrency.toUpperCase() !== "HTG"
              ? NormalizedAmountResolver.resolveToHTG(
                  rawAllowances,
                  allowCurrency,
                  normDate,
                  normalizationContext,
                  "BRH",
                  explicitRate
                )
              : rawAllowances;
          allowances += normalizedAllowances * factor;

          const isSalesHtg = p.salesHtg !== undefined && p.salesHtg !== null;
          const rawSales =
            p.salesHtg ??
            (p.sales_cents
              ? p.sales_cents / 100
              : p.salesVolume || p.sales_gl || 0);
          const salesCurrency = isSalesHtg ? "HTG" : currency;
          const normalizedSales =
            normalizationContext && rawSales !== 0 && salesCurrency.toUpperCase() !== "HTG"
              ? NormalizedAmountResolver.resolveToHTG(
                  rawSales,
                  salesCurrency,
                  normDate,
                  normalizationContext,
                  "BRH",
                  explicitRate
                )
              : rawSales;
          salesFromPayroll += normalizedSales * factor;

          const pHours =
            p.workedHours ??
            p.worked_hours ??
            (p.worked_minutes ? p.worked_minutes / 60 : p.hours || 0);
          payrollHours += (Number(pHours) || 0) * factor;
        });
      } else if (!isCashMode && empPayrolls.length === 0 && empAttendance.length > 0) {
        const rawBaseSalary =
          emp.salaryBaseHtg ??
          emp.baseSalary ??
          (emp as any).base_salary ??
          ((emp as any).base_salary_cents ? (emp as any).base_salary_cents / 100 : 0);
        const empCurr = String((emp as any).currency || "HTG").toUpperCase();
        monthlySalary =
          normalizationContext && rawBaseSalary !== 0 && empCurr !== "HTG"
            ? NormalizedAmountResolver.resolveToHTG(
                rawBaseSalary,
                empCurr,
                endDate || undefined,
                normalizationContext
              )
            : rawBaseSalary;
      }

      if (commissions === 0) {
        commissions = empTxs
          .filter((t) => t.type === "COMPENSATION" || t.type === "BONUS")
          .reduce((s, t: any) => {
            const isAlreadyHtg = t.amount_htg !== undefined || t.amountHtg !== undefined;
            const amt =
              t.amount_htg ??
              t.amountHtg ??
              t.amount ??
              (t.amount_cents !== undefined ? t.amount_cents / 100 : undefined) ??
              (t.amountCents !== undefined ? t.amountCents / 100 : 0);
            const currency = isAlreadyHtg
              ? "HTG"
              : t.currency || t.currency_code || t.currencyCode || "HTG";
            const date = toDateOnly(t.date || t.created_at);
            const explicitRate = t.exchange_rate ?? t.exchangeRate;
            const normalized =
              normalizationContext && amt !== 0 && currency.toUpperCase() !== "HTG"
                ? NormalizedAmountResolver.resolveToHTG(
                    amt,
                    currency,
                    date,
                    normalizationContext,
                    "BRH",
                    explicitRate
                  )
                : amt;
            return s + normalized;
          }, 0);
      }
      const benefitsCost = Math.round(commissions + allowances);
      const totalEmploymentCost = Math.round(monthlySalary + employerContributions);

      // Attendance & Contractual Hours Resolution (Zero 8-Hour Fallback)
      const empContract = safeContracts.find((c) =>
        empIdCandidates.has(String(c.employeeId || (c as any).employee_id || ""))
      );
      const empHoursRes = resolveEmployeeContractualHours(emp, empContract, businessSettings);
      const specificDays =
        (empContract as any)?.workingDays ||
        (emp as any)?.workingDays ||
        ((empContract as any)?.workingDaysPerWeek || (emp as any)?.workingDaysPerWeek
          ? undefined
          : businessSettings?.workingDays || businessSettings?.attendanceRules?.workingDays);
      const totalExpectedDays =
        startDate && endDate && !empHoursRes.isIncompleteConfig && empHoursRes.dailyHours
          ? AnalyticsEngine.getEmployeeExpectedWorkingDays(
              startDate,
              endDate,
              empHoursRes.workingDaysPerWeek,
              holidaysList,
              specificDays
            )
          : 0;
      const expectedHours =
        empHoursRes.isIncompleteConfig || !empHoursRes.dailyHours
          ? 0
          : totalExpectedDays * empHoursRes.dailyHours;

      const avgCostPerDay = totalExpectedDays > 0 ? Math.round(totalEmploymentCost / totalExpectedDays) : 0;
      const avgCostPerHour = expectedHours > 0 ? Math.round(totalEmploymentCost / expectedHours) : 0;

      const lateArrivals = empAttendance.filter((a) => {
        const st = String(a.status || "").toUpperCase();
        return st === "LATE" || st === "RETARD";
      }).length;
      const unauthorizedAbsences = empAttendance.filter(
        (a) => String(a.status || "").toUpperCase() === "ABSENT"
      ).length;
      const leaveDays = empAttendance.filter((a) => {
        const st = String(a.status || "").toUpperCase();
        return st === "LEAVE" || st === "VACATION" || st === "ON_LEAVE" || st === "CONGE";
      }).length;

      const getAttHours = (a: AttendanceRecord | any): number => {
        if (!a) return 0;
        const st = String(a.status || "").toUpperCase();
        if (st === "ABSENT" || st === "CANCELLED" || st === "VOID" || st === "REJECTED") {
          return 0;
        }
        const directHours = [a.realHours, a.hoursWorked, a.hours_worked, a.totalHours, a.workedHours];
        for (const h of directHours) {
          const num = typeof h === "number" ? h : typeof h === "string" && h.trim() !== "" ? Number(h) : NaN;
          if (!isNaN(num) && num > 0) return Number(num.toFixed(2));
        }
        const directMinutes = [a.totalMinutes, a.worked_minutes, a.workedMinutes, a.durationMinutes, a.duration_minutes];
        for (const m of directMinutes) {
          const num = typeof m === "number" ? m : typeof m === "string" && m.trim() !== "" ? Number(m) : NaN;
          if (!isNaN(num) && num > 0) return Number((num / 60).toFixed(2));
        }

        const rawIn = a.checkIn || a.check_in || a.checkInTime || a.check_in_time;
        const rawOut = a.checkOut || a.check_out || a.checkOutTime || a.check_out_time;

        if (rawIn && rawOut) {
          const dIn = extractTimestampDate(rawIn);
          const dOut = extractTimestampDate(rawOut);
          if (dIn && dOut && dOut > dIn) {
            const hrs = (dOut.getTime() - dIn.getTime()) / 3600000;
            if (hrs > 0 && hrs <= 24) return Number(hrs.toFixed(2));
          }

          const strIn = extractTimeOnlyStr(rawIn);
          const strOut = extractTimeOnlyStr(rawOut);
          if (strIn.includes(":") && strOut.includes(":")) {
            const [h1, m1] = strIn.split(":").map(Number);
            const [h2, m2] = strOut.split(":").map(Number);
            if (!isNaN(h1) && !isNaN(h2)) {
              const mins1 = h1 * 60 + (m1 || 0);
              const mins2 = h2 * 60 + (m2 || 0);
              if (mins2 > mins1) return Number(((mins2 - mins1) / 60).toFixed(2));
            }
          }
        }

        if (typeof a.plannedHours === "number" && a.plannedHours > 0) return a.plannedHours;

        return 0;
      };
      let workedHours = empAttendance.reduce((sum, a) => {
        const st = String(a.status || "").toUpperCase();
        if (
          st === "ABSENT" ||
          st === "LEAVE" ||
          st === "VACATION" ||
          st === "ON_LEAVE" ||
          st === "CONGE" ||
          st === "CANCELLED" ||
          st === "VOID" ||
          st === "REJECTED"
        ) {
          return sum;
        }
        return sum + getAttHours(a);
      }, 0);

      // Fallback to payroll hours if attendance logs are absent
      if (workedHours === 0 && payrollHours > 0) {
        workedHours = payrollHours;
      }
      workedHours = parseFloat(workedHours.toFixed(1));

      const rawOvertimeHours = empAttendance.reduce((sum, a) => {
        const baselineHours =
          typeof a.plannedHours === "number" && a.plannedHours > 0
            ? a.plannedHours
            : empHoursRes.dailyHours || 0;
        return sum + Math.max(0, getAttHours(a) - baselineHours);
      }, 0);
      const overtimeHours = parseFloat(rawOvertimeHours.toFixed(1));

      const attendanceRate = expectedHours > 0 ? Math.min(100, Math.round((workedHours / expectedHours) * 100)) : 0;
      const absenceRate = totalExpectedDays > 0 ? Math.min(100, Math.round((unauthorizedAbsences / totalExpectedDays) * 100)) : 0;
      const productivityHours = Math.round(workedHours * (1 - lateArrivals * 0.015));

      // Operational Calculation
      const salesGenerated = empTxs
        .filter((t) => {
          const typeUpper = (t.type || "").toUpperCase();
          const catUpper = (t.category || "").toUpperCase();
          return (
            typeUpper === "INCOME" ||
            typeUpper === "SALES" ||
            typeUpper === "REVENUE" ||
            ((typeUpper === "" || typeUpper === "CREDIT") &&
              (catUpper === "REVENUE" ||
                catUpper === "SALES" ||
                catUpper === "VENTES" ||
                catUpper === "INCOME"))
          );
        })
        .reduce((sum, t: any) => {
          const isAlreadyHtg = t.amount_htg !== undefined || t.amountHtg !== undefined;
          const amt =
            t.amount_htg ??
            t.amountHtg ??
            t.amount ??
            (t.amount_cents !== undefined ? t.amount_cents / 100 : undefined) ??
            (t.amountCents !== undefined ? t.amountCents / 100 : 0);
          const currency = isAlreadyHtg
            ? "HTG"
            : t.currency || t.currency_code || t.currencyCode || "HTG";
          const date = toDateOnly(t.date || t.created_at);
          const explicitRate = t.exchange_rate ?? t.exchangeRate;
          const normalized =
            normalizationContext && amt !== 0 && currency.toUpperCase() !== "HTG"
              ? NormalizedAmountResolver.resolveToHTG(
                  amt,
                  currency,
                  date,
                  normalizationContext,
                  "BRH",
                  explicitRate
                )
              : amt;
          return sum + normalized;
        }, 0);

      const salesFromActivities = empActivities.reduce((sum, a: any) => {
        const isAlreadyHtg = a.sales_amount_htg !== undefined;
        const amt = a.sales_amount_htg ?? a.sales_amount ?? a.salesAmount ?? 0;
        const currency = isAlreadyHtg ? "HTG" : a.currency || a.currency_code || a.currencyCode || "HTG";
        const date = toDateOnly(a.date || a.created_at);
        const normalized =
          normalizationContext && amt !== 0 && currency.toUpperCase() !== "HTG"
            ? NormalizedAmountResolver.resolveToHTG(amt, currency, date, normalizationContext)
            : amt;
        return sum + normalized;
      }, 0);

      const hasActivity =
        empAttendance.length > 0 ||
        empTxs.length > 0 ||
        activeEmpPayrolls.length > 0 ||
        empActivities.length > 0 ||
        workedHours > 0;

      const transactionsProcessed = empTxs.length;
      const invoicesProcessed = empTxs.filter((t) => t.type === "INCOME" || t.type === "EXPENSE").length;
      const customersServed = 0;
      const tasksCompleted = 0;
      const projectsAssigned = 0;
      const projectsCompleted = 0;
      const unitsProduced = 0;

      // Revenue Generation Logic (Direct Sales, Payroll-attributed Sales, or Department Activities)
      const revenueGenerated = Math.max(salesGenerated, salesFromPayroll, salesFromActivities);

      const grossProfitGenerated = revenueGenerated - totalEmploymentCost;

      // Efficiency Metrics
      const revenuePerHour = workedHours > 0 ? Math.round(revenueGenerated / workedHours) : 0;
      const revenuePerDay = totalExpectedDays > 0 ? Math.round(revenueGenerated / totalExpectedDays) : 0;
      const revenuePerPayrollDollar = totalEmploymentCost > 0 ? Number((revenueGenerated / totalEmploymentCost).toFixed(2)) : 0;
      const costPerOutput = Math.round(totalEmploymentCost / (transactionsProcessed || 1));
      const outputPerHour = workedHours > 0 ? Number((transactionsProcessed / workedHours).toFixed(2)) : 0;

      const productivityScore = hasActivity && expectedHours > 0 ? Math.max(0, Math.min(100, Math.round((workedHours / expectedHours) * 100 - lateArrivals * 2))) : 0;
      const efficiencyScore = hasActivity && totalEmploymentCost > 0 ? Math.max(0, Math.min(100, Math.round((revenuePerPayrollDollar / 3) * 100))) : 0;
      const performanceScore = hasActivity ? Math.round((productivityScore + efficiencyScore + attendanceRate) / 3) : 0;
      const utilizationRate = expectedHours > 0 ? Math.round((workedHours / expectedHours) * 100) : 0;

      // Profitability Metrics
      const employeeCost = totalEmploymentCost;
      const employeeRevenue = revenueGenerated;
      const employeeGrossMargin = grossProfitGenerated;
      const roi = hasActivity && employeeCost > 0 ? Math.round(((employeeRevenue - employeeCost) / employeeCost) * 100) : 0;
      const profitContribution = employeeGrossMargin;
      const netValueCreated = employeeGrossMargin;
      const profitabilityIndex = employeeCost > 0 ? Number((employeeRevenue / employeeCost).toFixed(2)) : 0;

      let profitabilityLabel: "Excellent" | "Good" | "Needs Attention" | "Critical" = "Needs Attention";
      if (roi >= 120) profitabilityLabel = "Excellent";
      else if (roi >= 40) profitabilityLabel = "Good";
      else if (roi >= 0) profitabilityLabel = "Needs Attention";
      else profitabilityLabel = "Critical";

      // DEF-9B-09: Executive Operational Performance Heuristic (Score 0-100).
      const attendanceComponent = attendanceRate * 0.25;
      const productivityComponent = productivityScore * 0.25;
      const profitabilityComponent = Math.min(100, Math.max(0, (roi / 200) * 100)) * 0.25;
      const complianceComponent = hasActivity ? Math.max(0, 100 - lateArrivals * 5 - unauthorizedAbsences * 15) * 0.25 : 0;

      const healthScoreValue = hasActivity
        ? Math.round(attendanceComponent + productivityComponent + profitabilityComponent + complianceComponent)
        : 0;

      let healthLabel: "Excellent" | "Good" | "Needs Attention" | "Critical" = "Needs Attention";
      let badgeColor = "bg-slate-800/40 text-slate-400 border-slate-700/40";

      if (hasActivity) {
        if (healthScoreValue >= 90) {
          healthLabel = "Excellent";
          badgeColor = "bg-emerald-500/10 text-emerald-400 border-emerald-500/30";
        } else if (healthScoreValue >= 75) {
          healthLabel = "Good";
          badgeColor = "bg-cyan-500/10 text-cyan-400 border-cyan-500/30";
        } else if (healthScoreValue >= 55) {
          healthLabel = "Needs Attention";
          badgeColor = "bg-amber-500/10 text-amber-400 border-amber-500/30";
        } else {
          healthLabel = "Critical";
          badgeColor = "bg-rose-500/10 text-rose-400 border-rose-500/30";
        }
      }

      // Trends from current period
      const dates = [period];
      const productivityTrend = dates.map((d, idx) => ({
        date: d,
        score: productivityScore,
      }));

      const attendanceTrend = dates.map((d, idx) => ({
        date: d,
        rate: attendanceRate,
      }));

      const payrollVsRevenueTrend = dates.map((d, idx) => ({
        date: d,
        cost: Math.round(totalEmploymentCost),
        revenue: Math.round(revenueGenerated),
      }));

      return {
        employeeId: emp.id,
        employeeName: emp.name,
        email: emp.email || `${emp.id}@entreprise.ht`,
        role: emp.role || "Employé",
        departmentId: emp.departmentId || (emp as any).department_id || "general",
        departmentName: deptName,
        branchId: emp.branchId || (emp as any).branch_id || "main",
        branchName: branchName,
        avatarUrl: (emp as any).avatarUrl,
        employmentType: emp.status || "Plein temps",
        status: "ACTIVE",

        financial: {
          monthlySalary,
          employerContributions,
          benefitsCost,
          totalEmploymentCost,
          payrollCostTrend: "STABLE",
          avgCostPerDay,
          avgCostPerHour,
        },
        attendance: {
          attendanceRate,
          lateArrivals,
          absenceRate,
          unauthorizedAbsences,
          leaveDays,
          overtimeHours,
          expectedHours,
          workedHours,
          productivityHours,
        },
        operational: {
          tasksCompleted,
          projectsAssigned,
          projectsCompleted,
          salesGenerated,
          invoicesProcessed,
          customersServed,
          transactionsProcessed,
          unitsProduced,
          revenueGenerated,
          grossProfitGenerated,
        },
        efficiency: {
          revenuePerHour,
          revenuePerDay,
          revenuePerPayrollDollar,
          costPerOutput,
          outputPerHour,
          productivityScore,
          efficiencyScore,
          performanceScore,
          utilizationRate,
        },
        profitability: {
          employeeCost,
          employeeRevenue,
          employeeGrossMargin,
          roi,
          profitContribution,
          netValueCreated,
          profitabilityIndex,
          profitabilityLabel,
        },
        healthScore: {
          score: healthScoreValue,
          label: healthLabel,
          badgeColor,
          attendanceScore: attendanceRate,
          performanceScore,
          productivityScore,
          profitabilityScore: Math.min(100, Math.max(0, Math.round((roi / 200) * 100))),
          complianceScore: Math.max(0, 100 - lateArrivals * 5 - unauthorizedAbsences * 15),
          qualityScore: 92,
        },
        crossDepartmentAttribution: RevenueAttributionService.calculateEmployeeAttribution(emp, safeTransactions, businessDepts, safeActivities, normalizationContext).operationalDistribution,
        productivityTrend,
        attendanceTrend,
        payrollVsRevenueTrend,
      };
    });

    // 2. Calculate Department Profitability Records using the new operational attribution model
    const departmentRecords: DepartmentProfitabilityRecord[] = businessDepts.map((dept) => {
      const summary = RevenueAttributionService.calculateDepartmentProfitability(
        dept,
        businessEmployees,
        safeTransactions,
        safePayroll,
        safeActivities,
        normalizationContext
      );

      // Find employees who had operational sales in this department OR whose home HR department is this department
      const deptEmployees = employeeRecords.filter((e) => {
        const hasSalesInDept = e.crossDepartmentAttribution && e.crossDepartmentAttribution[dept.id] && e.crossDepartmentAttribution[dept.id].revenue > 0;
        const resolvedDept = ReferenceResolver.resolveDepartment(departments, e.departmentId);
        const isHome = resolvedDept ? resolvedDept.id === dept.id : e.departmentId === dept.id;
        return hasSalesInDept || isHome;
      });

      const totalEmployees = deptEmployees.length;
      const totalPayrollCost = summary.totalDirectLaborCost;
      const revenueGenerated = summary.operationalRevenue;
      const grossMargin = summary.contributionMargin;
      const departmentProfit = summary.contributionMargin;

      const averageProductivity = totalEmployees > 0
        ? Math.round(deptEmployees.reduce((sum, e) => sum + e.efficiency.productivityScore, 0) / totalEmployees)
        : 0;

      const averageAttendance = totalEmployees > 0
        ? Math.round(deptEmployees.reduce((sum, e) => sum + e.attendance.attendanceRate, 0) / totalEmployees)
        : 0;

      const averagePerformance = totalEmployees > 0
        ? Math.round(deptEmployees.reduce((sum, e) => sum + e.efficiency.performanceScore, 0) / totalEmployees)
        : 0;

      const averageSalary = summary.headcountHome > 0 ? Math.round(summary.homeEmployeePayrollCost / summary.headcountHome) : 0;
      const averageRevenuePerEmployee = summary.activeSellingEmployees > 0 ? Math.round(summary.operationalRevenue / summary.activeSellingEmployees) : 0;
      const averageCostPerEmployee = totalEmployees > 0 ? Math.round(summary.totalDirectLaborCost / totalEmployees) : 0;

      const departmentProfitabilityScore = summary.operatingMarginPercentage;

      let riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" = "LOW";
      if (departmentProfitabilityScore < 40 || averageAttendance < 70) riskLevel = "CRITICAL";
      else if (departmentProfitabilityScore < 60 || averageAttendance < 80) riskLevel = "HIGH";
      else if (departmentProfitabilityScore < 80) riskLevel = "MEDIUM";

      const employeeBreakdown = deptEmployees.map((e) => {
        const deptSales = e.crossDepartmentAttribution?.[dept.id]?.revenue || 0;
        const isHome = e.departmentId === dept.id;
        
        // Resolve default commission rate from business policies without default fallback to 0 (to preserve NO_DATA)
        const tenantDefaultCommRate = businessSettings?.payroll_policies?.defaultCommissionRate ?? businessSettings?.payroll?.default_commission_rate;
        const originalEmp = safeEmployees.find(emp => emp.id === e.employeeId);
        const resolvedCommRate = CommissionEngine.resolveCommissionRate(originalEmp, undefined, undefined, tenantDefaultCommRate ?? undefined);
        
        let actualComm: number | null = null;
        let employeeCommRate: number | null = null;
        let commissionStatus: "RESOLVED" | "NO_DATA" = "NO_DATA";

        if (resolvedCommRate !== null) {
          employeeCommRate = resolvedCommRate;
          actualComm = deptSales * resolvedCommRate;
          commissionStatus = "RESOLVED";
        }

        const cost = isHome ? e.financial.totalEmploymentCost : actualComm;
        const profit = cost !== null ? deptSales - cost : null;

        return {
          id: e.employeeId,
          name: e.employeeName,
          cost: cost !== null ? Math.round(cost) : null,
          revenue: Math.round(deptSales),
          profit: profit !== null ? Math.round(profit) : null,
          commissionRate: employeeCommRate,
          commissionStatus,
        };
      });

      const costVsRevenueHistory = [{ period, cost: totalPayrollCost, revenue: revenueGenerated, profit: revenueGenerated - totalPayrollCost }];

      return {
        departmentId: dept.id,
        departmentName: dept.name,
        managerName: "Directeur de Département",
        totalEmployees,
        totalPayrollCost,
        revenueGenerated,
        grossMargin,
        departmentProfit,
        averageProductivity,
        averageAttendance,
        averagePerformance,
        averageSalary,
        averageRevenuePerEmployee,
        averageCostPerEmployee,
        departmentProfitabilityScore,
        trend: "UP",
        riskLevel,
        employeeBreakdown,
        costVsRevenueHistory,
      };
    });

    // 3. Compute Rankings
    const sortedByPerformance = [...employeeRecords].sort((a, b) => b.efficiency.performanceScore - a.efficiency.performanceScore);
    const sortedByProfitability = [...employeeRecords].sort((a, b) => b.profitability.employeeGrossMargin - a.profitability.employeeGrossMargin);
    const sortedByAttendance = [...employeeRecords].sort((a, b) => b.attendance.attendanceRate - a.attendance.attendanceRate);
    const sortedByProductivity = [...employeeRecords].sort((a, b) => b.efficiency.productivityScore - a.efficiency.productivityScore);
    const sortedByRevenue = [...employeeRecords].sort((a, b) => b.profitability.employeeRevenue - a.profitability.employeeRevenue);
    const sortedByRoi = [...employeeRecords].sort((a, b) => b.profitability.roi - a.profitability.roi);
    const sortedByCostPerRevenue = [...employeeRecords].sort((a, b) => a.efficiency.costPerOutput - b.efficiency.costPerOutput);
    const sortedByRiskEmployees = [...employeeRecords].sort((a, b) => a.healthScore.score - b.healthScore.score);

    const sortedDeptsByPerf = [...departmentRecords].sort((a, b) => b.departmentProfitabilityScore - a.departmentProfitabilityScore);
    const sortedDeptsByProfit = [...departmentRecords].sort((a, b) => b.departmentProfit - a.departmentProfit);
    const sortedDeptsByRisk = [...departmentRecords].sort((a, b) => a.departmentProfitabilityScore - b.departmentProfitabilityScore);

    const rankings: WorkforceRankings = {
      topPerformingEmployees: sortedByPerformance.slice(0, 10),
      topPerformingDepartments: sortedDeptsByPerf.slice(0, 10),
      mostProfitableEmployees: sortedByProfitability.slice(0, 10),
      mostProfitableDepartments: sortedDeptsByProfit.slice(0, 10),
      mostImprovedEmployees: sortedByPerformance.slice(0, 10),
      highestAttendanceEmployees: sortedByAttendance.slice(0, 10),
      highestProductivityEmployees: sortedByProductivity.slice(0, 10),
      highestRevenueEmployees: sortedByRevenue.slice(0, 10),
      highestRoiEmployees: sortedByRoi.slice(0, 10),
      lowestCostPerRevenueEmployees: sortedByCostPerRevenue.slice(0, 10),
      highestRiskEmployees: sortedByRiskEmployees.slice(0, 10),
      highestRiskDepartments: sortedDeptsByRisk.slice(0, 10),
    };

    // 4. Generate AI Advisor Insights & Recommendations (Real Data Only)
    const insights: WorkforceAdvisorInsight[] = [];
    const recommendations: WorkforceAdvisorRecommendation[] = [];

    const totalCompanyRevenue = employeeRecords.reduce((sum, e) => sum + e.profitability.employeeRevenue, 0);
    const totalCompanyCost = employeeRecords.reduce((sum, e) => sum + e.financial.totalEmploymentCost, 0);
    const activeWorkedEmployees = employeeRecords.filter((e) => e.attendance.workedHours > 0 || e.profitability.employeeRevenue > 0 || e.financial.totalEmploymentCost > 0);
    const hasCompanyActivity = activeWorkedEmployees.length > 0 || totalCompanyRevenue > 0 || totalCompanyCost > 0;

    // 5. Generate AI Executive Summary
    const avgHealthScore = hasCompanyActivity && activeWorkedEmployees.length > 0
      ? Math.round(activeWorkedEmployees.reduce((s, e) => s + e.healthScore.score, 0) / activeWorkedEmployees.length)
      : 0;

    let healthLabel: "Excellent" | "Good" | "Needs Attention" | "Critical" = "Needs Attention";
    if (hasCompanyActivity) {
      if (avgHealthScore >= 90) healthLabel = "Excellent";
      else if (avgHealthScore >= 75) healthLabel = "Good";
      else if (avgHealthScore >= 55) healthLabel = "Needs Attention";
      else healthLabel = "Critical";
    }

    const totalNetValue = totalCompanyRevenue - totalCompanyCost;
    const overallRoi = hasCompanyActivity && totalCompanyCost > 0 ? Math.round((totalNetValue / totalCompanyCost) * 100) : 0;

    const dataAvailabilityStatus = hasCompanyActivity ? "COMPLETE" : "INSUFFICIENT";

    if (!hasCompanyActivity) {
      insights.push({
        id: "ins_no_data",
        category: "PRODUCTIVITY",
        severity: "WARNING",
        message: "Aucune transaction, pointage ou bulletin de paie n'a été enregistré pour la période sélectionnée.",
        metricProof: "0 pointages • 0 HTG de ventes • 0 bulletin"
      });
      recommendations.push({
        id: "rec_adjust_dates",
        title: "Ajuster la période temporelle",
        type: "REVIEW_SCHEDULES",
        targetType: "DEPARTMENT",
        targetId: "all",
        targetName: "Toute l'organisation",
        impact: "MEDIUM",
        description: "Sélectionnez une période ou une plage de dates comprenant des opérations d'entreprise réelles.",
        metricsReference: "Plage de dates vide"
      });
    }

    const executiveSummary: WorkforceExecutiveSummary = {
      headline: hasCompanyActivity
        ? `Analyse Exécutive de Rentabilité du Capital Humain (${period})`
        : `Aucune activité RH enregistrée sur la période (${period})`,
      currentWorkforceHealthScore: avgHealthScore,
      currentWorkforceHealthLabel: healthLabel,
      totalWorkforceCost: totalCompanyCost,
      totalWorkforceRevenue: totalCompanyRevenue,
      totalNetValueCreated: totalNetValue,
      overallRoi,
      operationalRisksCount: sortedByRiskEmployees.filter((e) => e.healthScore.score > 0 && e.healthScore.score < 65).length,
      keyOpportunitiesCount: sortedByRoi.filter((e) => e.profitability.roi > 150).length,
      recommendedActionsCount: recommendations.length,
      priorityLevel: avgHealthScore < 70 ? "HIGH" : "MEDIUM",
      confidenceScore: hasCompanyActivity ? 96 : 0,
      dataAvailabilityStatus,
      dataAvailabilityMessage: !hasCompanyActivity ? "Aucune donnée enregistrée sur la période sélectionnée." : undefined,
      insights,
      recommendations,
    };

    return {
      generatedAt: new Date().toISOString(),
      businessId,
      period,
      employees: employeeRecords,
      departments: departmentRecords,
      rankings,
      executiveSummary,
    };
  }
}
