import { PayrollCycle, PayrollRecord, Employee, ERPEvent, ForensicLog, AttendanceRecord, SalaryAdvance, PayrollBonus, PayrollDeduction, LedgerTransaction, EmployeeReceivable } from "../../types";
import { resolveTaxRatesForDate } from "../../components/payroll/services/PayrollCalculationEngine";
import { TaxPolicyEngine } from "./TaxPolicyEngine";
import { BusinessAdministrationRepository, BusinessTaxConfiguration } from "../../repositories/BusinessAdministrationRepository";
import { ForensicLogRepository } from "../../repositories/ForensicLogRepository";
import { PayrollRepository } from "../../repositories/PayrollRepository";
import { PayrollPolicyRepository } from "../../repositories/PayrollPolicyRepository";
import { PayrollPolicyResolver } from "./PayrollPolicyResolver";
import { generateSignature } from "../../data";
import { EventBus } from "../../modules/runtime/EventBus";
import * as firestoreSdk from "firebase/firestore";
import { doc, setDoc, serverTimestamp, getDocs, query, collection, where } from "firebase/firestore";
import { db, auth } from "../../lib/firebase";
import { AccountingEngine } from "../AccountingEngine";
import { CommissionEngine } from "../CommissionEngine";
import { FinopsException } from "../../modules/runtime/FinopsException";
import { EmployeeReceivableService } from "./EmployeeReceivableService";
import { PayrollLockService } from "./PayrollLockService";
import {
  AttendanceRulesExtended,
  resolvePayrollAttendanceDay
} from "../../domains/attendance/attendanceCalculator";
import { getTodayInBusinessTimezone } from "../../domains/attendance/manualOverrideCalculator";
import {
  calculateUnifiedSurvivalFloor,
  BLOCKING_ATTENDANCE_STATUSES
} from "../../domains/payroll/services/PayrollIntegrityEngine";
import { IRI_IMPLEMENTATION_BLOCKED_BY_POLICY_DATA } from "../../constants/finance";

function guardedLimit(count: number) {
  try {
    return typeof (firestoreSdk as any).limit === "function" ? [(firestoreSdk as any).limit(count)] : [];
  } catch {
    return [];
  }
}

export interface ProcessPayrollCycleOptions {
  currentUser?: { name: string; id: string; role?: string };
  attendanceRecords?: AttendanceRecord[];
  salaryAdvances?: SalaryAdvance[];
  payrollBonuses?: PayrollBonus[];
  payrollDeductions?: PayrollDeduction[];
  ledgerTransactions?: LedgerTransaction[];
  employeeContracts?: any[];
  taxConfig?: BusinessTaxConfiguration;
  enableTaxes?: boolean;
  policies?: Record<string, any>;
  onAddCycle?: (cycle: PayrollCycle) => void;
  onAddRecords?: (records: PayrollRecord[]) => void;
  onUpdateCycle?: (cycleId: string, updates: Partial<PayrollCycle>) => void;
  onAddTransaction?: (tx: LedgerTransaction) => void;
  onAddEvent?: (ev: ERPEvent) => void;
  onAddForensicLog?: (log: ForensicLog) => void;
  targetStatus?: "CALCULATED" | "LOCKED" | "COMMITTED";
  firestoreAdmin?: any;
}

export const PayrollService = {
  /**
   * Calculates and processes a payroll cycle for active employees according to business rules:
   * - Fixed, Commission, Hybrid pay models
   * - Attendance hours, overtime 1.5x/2x, absences and tardiness penalties
   * - Unreimbursed salary advances deductions
   * - Primes/bonuses additions
   * - Dynamic ONA (6%) / OFATMA (2%) tax rates with active/inactive toggles
   * - Survival Floor protection (15,000 HTG)
   * - Comprehensive debug tracing logs
   */
  async processPayrollCycle(
    cycle: PayrollCycle,
    employees: Employee[],
    businessId: string,
    options: ProcessPayrollCycleOptions = {}
  ): Promise<PayrollRecord[]> {
    if (["SEALED", "LOCKED", "VALIDATED", "PAID"].includes(cycle.status)) {
      console.warn(`[CycleImmutabilityViolation] Cycle ${cycle.id} is in protected status '${cycle.status}' and is immutable. Skipping recalculation.`);
      return [];
    }

    console.debug(`[Payroll] Starting calculation for cycle: ${cycle.id} in business ${businessId}`);

    // Emit PAYROLL_CYCLE_READY over EventBus (single emission)
    EventBus.publish(
      EventBus.createEvent({
        type: "PAYROLL_CYCLE_READY",
        businessId,
        module: "PAYROLL",
        aggregate: "PayrollCycle",
        payload: {
          cycleId: cycle.id,
          cycleName: cycle.cycleName || cycle.label,
          startDate: cycle.startDate,
          endDate: cycle.endDate,
          business_id: businessId,
        },
      })
    );

    // 1. Fetch Dynamic Payroll Policies and Tax Configuration via SSOT Resolver
    console.debug(`[Payroll] Fetching dynamic payroll policies for business ${businessId}...`);
    let resolvedPolicy: any = null;
    try {
      resolvedPolicy = await PayrollPolicyResolver.resolveEffectivePolicy({
        businessId,
        effectiveDate: cycle.startDate || cycle.endDate,
      });
    } catch (resolveErr) {
      console.warn("[Payroll] Could not resolve effective policy via PayrollPolicyResolver:", resolveErr);
    }

    let fetchedPolicies = {};
    try {
      fetchedPolicies = await BusinessAdministrationRepository.getPayrollPolicies(businessId);
    } catch (policyErr) {
      console.warn("[Payroll] Could not fetch dynamic payroll policies:", policyErr);
    }
    const hasTenantPolicy = !!resolvedPolicy?.policyId;
    const policies: any = hasTenantPolicy
      ? {
          ...fetchedPolicies,
          ...resolvedPolicy,
          ...(options.policies || {}),
        }
      : {
          ...(resolvedPolicy || {}),
          ...fetchedPolicies,
          ...(options.policies || {}),
        };
    if (options.policies?.enableSurvivalFloor !== undefined) {
      policies.enableSurvivalFloor = options.policies.enableSurvivalFloor;
      policies.enable_survival_floor = options.policies.enableSurvivalFloor;
      if (policies.survivalFloor) {
        policies.survivalFloor = { ...policies.survivalFloor, enabled: options.policies.enableSurvivalFloor };
      }
    }
    if (options.policies?.survivalFloorHTG !== undefined) {
      policies.survivalFloorHTG = options.policies.survivalFloorHTG;
      policies.survivalFloor = options.policies.survivalFloorHTG;
    }
    if (options.policies?.requireAttendanceForPayroll !== undefined) {
      policies.requireAttendanceForPayroll = options.policies.requireAttendanceForPayroll;
      policies.require_attendance_for_payroll = options.policies.requireAttendanceForPayroll;
      if (policies.attendance) {
        policies.attendance = { ...policies.attendance, excludeWithoutRecords: options.policies.requireAttendanceForPayroll };
      }
    }
    console.debug(`[Payroll] Policies loaded:`, policies);

    let taxConfig = options.taxConfig;
    if (!taxConfig) {
      try {
        taxConfig = await BusinessAdministrationRepository.getTaxConfiguration(businessId);
      } catch (taxErr) {
        console.warn("[Payroll] Could not fetch tax configuration:", taxErr);
      }
    }
    if (hasTenantPolicy) {
      taxConfig = {
        ...taxConfig,
        enableTaxes: policies.enableTaxes,
        onaEnabled: (policies as any).onaEnabled ?? (taxConfig as any)?.onaEnabled,
        ofatmaEnabled: (policies as any).ofatmaEnabled ?? (taxConfig as any)?.ofatmaEnabled,
        cnssRateEmployee: policies.onaEmployeeRate ?? taxConfig?.cnssRateEmployee,
        cnssRateEmployer: policies.onaEmployerRate ?? taxConfig?.cnssRateEmployer,
        cnsRateEmployee: policies.ofatmaEmployeeRate ?? taxConfig?.cnsRateEmployee,
        cnsRateEmployer: policies.ofatmaEmployerRate ?? taxConfig?.cnsRateEmployer,
        survivalFloorHTG: policies.survivalFloorHTG ?? taxConfig?.survivalFloorHTG,
        currency: policies.currency || taxConfig?.currency || "HTG",
      } as any;
    } else if (taxConfig) {
      taxConfig = {
        ...taxConfig,
        enableTaxes: policies.enableTaxes ?? taxConfig.enableTaxes,
        onaEnabled: (taxConfig as any).onaEnabled ?? (policies as any).onaEnabled,
        ofatmaEnabled: (taxConfig as any).ofatmaEnabled ?? (policies as any).ofatmaEnabled,
        cnssRateEmployee: taxConfig.cnssRateEmployee ?? policies.onaEmployeeRate,
        cnssRateEmployer: taxConfig.cnssRateEmployer ?? policies.onaEmployerRate,
        cnsRateEmployee: taxConfig.cnsRateEmployee ?? policies.ofatmaEmployeeRate,
        cnsRateEmployer: taxConfig.cnsRateEmployer ?? policies.ofatmaEmployerRate,
        survivalFloorHTG: taxConfig.survivalFloorHTG ?? policies.survivalFloorHTG,
        currency: taxConfig.currency || policies.currency || "HTG",
      } as any;
    } else if (resolvedPolicy) {
      taxConfig = {
        enableTaxes: policies.enableTaxes,
        onaEnabled: (policies as any).onaEnabled ?? true,
        ofatmaEnabled: (policies as any).ofatmaEnabled ?? true,
        cnssRateEmployee: policies.onaEmployeeRate,
        cnssRateEmployer: policies.onaEmployerRate,
        cnsRateEmployee: policies.ofatmaEmployeeRate,
        cnsRateEmployer: policies.ofatmaEmployerRate,
        survivalFloorHTG: policies.survivalFloorHTG,
        currency: policies.currency || "HTG",
      } as any;
    } else if (policies && Object.keys(policies).length > 0) {
      taxConfig = {
        enableTaxes: policies.enableTaxes,
        onaEnabled: (policies as any).onaEnabled,
        ofatmaEnabled: (policies as any).ofatmaEnabled,
        cnssRateEmployee: policies.onaEmployeeRate ?? policies.cnssRateEmployee,
        cnssRateEmployer: policies.onaEmployerRate ?? policies.cnssRateEmployer,
        cnsRateEmployee: policies.ofatmaEmployeeRate ?? policies.cnsRateEmployee,
        cnsRateEmployer: policies.ofatmaEmployerRate ?? policies.cnsRateEmployer,
        survivalFloorHTG: policies.survivalFloorHTG,
        currency: policies.currency || "HTG",
      } as any;
    }
    const rates = resolveTaxRatesForDate(taxConfig, cycle.startDate || new Date().toISOString());
    const datedMasterEnabled = (rates as any).masterEnabled !== false;
    const isTaxesEnabled =
      (cycle as any).enableTaxes !== false &&
      options.enableTaxes !== false &&
      datedMasterEnabled &&
      TaxPolicyEngine.isSocialTaxEnabled(policies) &&
      TaxPolicyEngine.isSocialTaxEnabled(taxConfig);

    if (!isTaxesEnabled) {
      console.debug(`[Payroll] Taxes disabled for cycle ${cycle.id}, GOV FEES = 0`);
    }

    // Contextual arrays passed or default empty / fetched from persistence
    let attendanceRecords = options.attendanceRecords || [];
    let salaryAdvances = options.salaryAdvances || [];
    let payrollBonuses = options.payrollBonuses || [];
    let payrollDeductions = options.payrollDeductions || [];
    let ledgerTransactions = options.ledgerTransactions || [];

    if (salaryAdvances.length === 0 && businessId) {
      try {
        const snap = await getDocs(query(collection(db, "salary_advances"), where("business_id", "==", businessId), ...guardedLimit(500)));
        salaryAdvances = snap.docs.map((d) => ({ id: d.id, ...d.data() } as SalaryAdvance));
      } catch (err) {
        console.warn("[Payroll] Could not fetch salary_advances:", err);
      }
    }

    if (attendanceRecords.length === 0 && businessId) {
      try {
        const mergedById = new Map<string, AttendanceRecord>();
        const ingestDocs = (docs: any[]) => {
          for (const d of docs) {
            const raw = { id: d.id, ...d.data() } as AttendanceRecord;
            const dateStr = String(raw.date || "").slice(0, 10);
            if (cycle.startDate && dateStr && dateStr < cycle.startDate) continue;
            if (cycle.endDate && dateStr && dateStr > cycle.endDate) continue;
            const prev = mergedById.get(d.id);
            if (!prev) {
              mergedById.set(d.id, raw);
            } else {
              const prevTs = new Date(prev.updatedAt || 0).getTime();
              const nextTs = new Date(raw.updatedAt || 0).getTime();
              if (nextTs >= prevTs) {
                mergedById.set(d.id, { ...prev, ...raw });
              }
            }
          }
        };

        const dateConstraints = [
          where("business_id", "==", businessId),
          ...(cycle.startDate ? [where("date", ">=", cycle.startDate)] : []),
          ...(cycle.endDate ? [where("date", "<=", cycle.endDate)] : [])
        ];

        const [recSnap, logSnap] = await Promise.all([
          getDocs(query(collection(db, "attendance_records"), ...dateConstraints)).catch(() =>
            getDocs(query(collection(db, "attendance_records"), where("business_id", "==", businessId)))
          ),
          getDocs(query(collection(db, "attendance_logs"), ...dateConstraints)).catch(() => null)
        ]);
        if (recSnap?.docs) ingestDocs(recSnap.docs);
        if (logSnap?.docs) ingestDocs(logSnap.docs);
        attendanceRecords = Array.from(mergedById.values());
      } catch (err) {
        console.warn("[Payroll] Could not fetch attendance records/logs:", err);
      }
    }

    if (ledgerTransactions.length === 0 && businessId) {
      try {
        const snap = await getDocs(query(collection(db, "ledger_transactions"), where("business_id", "==", businessId), ...guardedLimit(500)));
        ledgerTransactions = snap.docs.map((d) => ({ id: d.id, ...d.data() } as LedgerTransaction));
      } catch (err) {
        console.warn("[Payroll] Could not fetch ledger_transactions:", err);
      }
    }

    // 2. Identify active employees for this business tenant with strict multi-tenant validation
    const targetBizId = businessId || cycle.business_id || (cycle as any).businessId || "";
    console.debug(`[PAYROLL_EMPLOYEES_LOAD_STARTED] Loading active employees for business ${targetBizId}...`);
    const activeEmployees = (employees || []).filter((e) => {
      let snakeTenant = e.business_id?.trim();
      let camelTenant = e.businessId?.trim();

      // Contradictory tenant check
      if (snakeTenant && camelTenant && snakeTenant !== camelTenant) {
        console.warn(`[MultiTenancyViolation] Employee ${e.id} has contradictory tenants: business_id="${snakeTenant}", businessId="${camelTenant}". Excluded.`);
        return false;
      }

      let empTenant = snakeTenant || camelTenant;
      if (!empTenant && targetBizId) {
        empTenant = targetBizId;
        e.business_id = targetBizId;
        e.businessId = targetBizId;
      }

      if (empTenant && targetBizId && empTenant !== targetBizId) {
        return false;
      }

      const stUpper = (e.status || "").toString().toUpperCase();
      const isNotInactive = stUpper !== "INACTIVE" && stUpper !== "TERMINATED" && stUpper !== "SUSPENDED" && stUpper !== "ARCHIVED";
      const isStatusActive = stUpper === "ACTIVE" || stUpper === "ONBOARDING" || stUpper === "PENDING" || !e.status;
      const isFlagActive = (e as any).isActive !== false && (e as any).is_active !== false;

      const isActive = (isStatusActive || isFlagActive) && isNotInactive;
      const isExcluded = (cycle.excludedEmployeeIds || []).includes(e.id);
      return isActive && !isExcluded;
    });

    console.debug(`[PAYROLL_EMPLOYEES_LOAD_SUCCEEDED] Loaded ${activeEmployees.length} active employees for business ${businessId}.`);

    // 3. Filter employees by Attendance / Work Activity for the payroll period
    // Automatically exclude anyone who does not have at least 1 day of work or attendance/pointage
    let eligibleEmployees = activeEmployees;
    const isAttendanceRequired =
      options.policies?.requireAttendanceForPayroll === true ||
      options.policies?.require_attendance_for_payroll === true ||
      (options.policies?.requireAttendanceForPayroll !== false &&
       options.policies?.require_attendance_for_payroll !== false &&
       policies?.requireAttendanceForPayroll === true &&
       (!options.policies || Object.keys(options.policies).length === 0));

    if (attendanceRecords.length > 0) {
      console.debug(`[Payroll] Verifying attendance and worked days for period ${cycle.startDate} to ${cycle.endDate}...`);
      eligibleEmployees = activeEmployees.filter((emp) => {
        const empAtt = attendanceRecords.filter(
          (att) =>
            (att.employeeId === emp.id || (att as any).employee_id === emp.id) &&
            (!cycle.startDate || !att.date || att.date >= cycle.startDate) &&
            (!cycle.endDate || !att.date || att.date <= cycle.endDate)
        );

        const todayStrForPayroll = getTodayInBusinessTimezone(policies?.timezone);
        const attendanceRulesForPayroll: AttendanceRulesExtended = {
          timezone: policies?.timezone,
          standardHoursPerDay: policies?.standardHoursPerDay,
          excusedPaid: Boolean(policies?.excusedPaid)
        };
        const hasAttendanceRecord = empAtt.length > 0;
        const hasWorkedDaysOrPointage = empAtt.some((att) => {
          const resolved = resolvePayrollAttendanceDay(att, todayStrForPayroll, attendanceRulesForPayroll);
          return resolved.paidHours > 0 || resolved.workedHours > 0 || resolved.isExcusedPaid;
        });
        const hasExplicitUnjustifiedAbsence = empAtt.some((att) => {
          const resolved = resolvePayrollAttendanceDay(att, todayStrForPayroll, attendanceRulesForPayroll);
          return resolved.isUnjustifiedAbsence || String(att.status || "").trim().toUpperCase() === "ABSENT";
        });

        const hasExplicitHours = typeof (emp as any).workedHours === "number" && (emp as any).workedHours > 0;
        const isHourly = (emp as any).paymentModel === "HOURLY" || (emp as any).pay_regime === "HOURLY";

        const hasSalesActivity = ledgerTransactions.some((tx) => {
          const st = String(tx.status || "").toUpperCase();
          if (
            st === "REVERSED" ||
            st === "CANCELLED" ||
            st === "CANCELED" ||
            st === "VOID" ||
            st === "PENDING" ||
            st === "REJECTED" ||
            st === "DRAFT"
          ) {
            return false;
          }
          const catU = String((tx as any).category || "").toUpperCase();
          return (
            (tx.employeeId === emp.id || (tx as any).employee_id === emp.id) &&
            (tx.type === "INCOME" ||
              catU === "SALE" ||
              catU === "SALES" ||
              catU === "SERVICE" ||
              catU === "SERVICES" ||
              catU === "REVENUE") &&
            (!cycle.startDate || !tx.date || tx.date >= cycle.startDate) &&
            (!cycle.endDate || !tx.date || tx.date <= cycle.endDate)
          );
        });

        if (hasAttendanceRecord) {
          if (!hasWorkedDaysOrPointage && !hasExplicitUnjustifiedAbsence && !hasExplicitHours && !hasSalesActivity) {
            console.debug(`[Payroll] Employee ${emp.id} (${emp.name}) has zero-hour attendance and 0 worked days in period. Excluded.`);
            return false;
          }
          return true;
        }

        if (isHourly && isAttendanceRequired && !hasExplicitHours && !hasSalesActivity) {
          console.debug(`[Payroll] Hourly employee ${emp.id} (${emp.name}) has no attendance recorded while required. Excluded.`);
          return false;
        }

        return true;
      });
      console.debug(`[Payroll] ${eligibleEmployees.length} out of ${activeEmployees.length} employees included after attendance & work verification.`);
    }

    if (eligibleEmployees.length === 0) {
      console.warn(`[Payroll] No eligible employees with attendance found for cycle ${cycle.id}. Returning empty records.`);
    }

    // LOT 02B1-D: Wire Attendance integrity audit fail-closed before calculating payroll
    if (attendanceRecords.length > 0 && (options as any).skipAttendanceAudit !== true) {
      const blockingAnomalies = attendanceRecords.filter((att) => {
        const inRange =
          (!cycle.startDate || att.date >= cycle.startDate) &&
          (!cycle.endDate || att.date <= cycle.endDate);
        if (!inRange) return false;
        const st = String(att.status || "").trim().toUpperCase();
        return BLOCKING_ATTENDANCE_STATUSES.has(st);
      });
      if (blockingAnomalies.length > 0) {
        const sample = blockingAnomalies[0];
        throw new FinopsException(
          "ATTENDANCE_INTEGRITY_BLOCKED",
          `Calcul de paie bloqué (fail-closed) : ${blockingAnomalies.length} anomalie(s) de présence non résolue(s) sur la période (ex: ${sample.employeeId || (sample as any).employee_id} le ${sample.date}, statut ${sample.status}).`
        );
      }
    }

    // 4. Process calculation per eligible employee
    console.debug(`[PAYROLL_CALCULATION_STARTED] Processing calculation for ${eligibleEmployees.length} eligible employees...`);
    const calculatedRecords: PayrollRecord[] = eligibleEmployees.map((emp) => {
      // Payment Model: FIXED, COMMISSION, HYBRID
      const paymentModel: "FIXED" | "COMMISSION" | "HYBRID" =
        emp.paymentModel || (emp as any).pay_regime || (emp as any).pay_profile || "FIXED";

      // 1. Base Salary: Monthly -> divided according to frequency (MONTHLY=1, BIWEEKLY=2, WEEKLY=4)
      const monthlyBaseSalary =
        emp.salaryBaseHtg ?? emp.baseSalary ?? ((emp as any).base_salary_cents !== undefined ? (emp as any).base_salary_cents / 100 : 0);

      const cycleFrequency = ((cycle as any).frequency || policies.frequency || "BIWEEKLY").toString().toUpperCase();
      const frequencyDivisor = cycleFrequency === "MONTHLY" ? 1 : cycleFrequency === "WEEKLY" ? 4 : 2;
      const quinzaineBase = paymentModel === "COMMISSION" ? 0 : Math.round((monthlyBaseSalary / frequencyDivisor) * 100) / 100;

      // 2. Required hours per cycle:
      const standardQuinzaineHours = policies.standardHoursPerCycle || policies.standardQuinzaineHours || (cycleFrequency === "MONTHLY" ? 173.33 : cycleFrequency === "WEEKLY" ? 40 : 96);
      const absenceThresholdHours = typeof policies.attendanceToleranceHours === "number" ? policies.attendanceToleranceHours : (standardQuinzaineHours - 2);

      // 3. Hourly Rate calculation (LOT 02B1-A: zero hardcoded Rodson override, zero synthetic 10,000 HTG fallback)
      let hourlyRate = 0;
      const empAny = emp as any;
      if (empAny.hourlyRate || empAny.hourly_rate) {
        hourlyRate = Number(empAny.hourlyRate || empAny.hourly_rate);
      } else if (quinzaineBase > 0 && standardQuinzaineHours > 0) {
        hourlyRate = Number((quinzaineBase / standardQuinzaineHours).toFixed(4));
      } else {
        hourlyRate = 0;
      }

      console.debug(
        `[Payroll Forensics] Step 1 - Base & Rate for ${emp.id} (${emp.name}): ` +
        `paymentModel=${paymentModel}, monthlyBase=${monthlyBaseSalary} HTG, quinzaineBase=${quinzaineBase} HTG, ` +
        `standardHours=${standardQuinzaineHours}h, hourlyRate=${hourlyRate} HTG/h`
      );

      // 4. Attendance & Hours Rule:
      // Filter attendance records for current employee in the cycle period
      const empAttendance = attendanceRecords.filter(
        (att) =>
          (att.employeeId === emp.id || (att as any).employee_id === emp.id) &&
          (!cycle.startDate || att.date >= cycle.startDate) &&
          (!cycle.endDate || att.date <= cycle.endDate)
      );

      let totalWorkedHours = 0;
      let tardinessMinutes = 0;
      let unexcusedAbsenceDays = 0;

      const todayStrForPayroll = getTodayInBusinessTimezone(policies?.timezone);
      const attendanceRulesForPayroll: AttendanceRulesExtended = {
        timezone: policies?.timezone,
        standardHoursPerDay: policies?.standardHoursPerDay,
        excusedPaid: Boolean(policies?.excusedPaid)
      };

      if (empAttendance.length > 0) {
        empAttendance.forEach((att) => {
          const attAny = att as any;
          // Normalize legacy workedHours / hours / totalMinutes aliases onto actualHours without inventing 8h
          const normalizedAtt =
            typeof att.realHours === "number" || typeof att.actualHours === "number"
              ? att
              : {
                  ...att,
                  realHours:
                    typeof attAny.workedHours === "number" && Number.isFinite(attAny.workedHours)
                      ? attAny.workedHours
                      : typeof attAny.hours === "number" && Number.isFinite(attAny.hours)
                        ? attAny.hours
                        : typeof attAny.totalMinutes === "number" && Number.isFinite(attAny.totalMinutes)
                          ? attAny.totalMinutes / 60
                          : 0
                };

          const resolved = resolvePayrollAttendanceDay(
            normalizedAtt,
            todayStrForPayroll,
            attendanceRulesForPayroll
          );

          totalWorkedHours += resolved.paidHours;
          if (resolved.lateMinutes > 0) {
            tardinessMinutes += resolved.lateMinutes;
          } else if (resolved.effectiveStatus === "LATE" || String(att.status || "").toUpperCase() === "LATE") {
            if (typeof attAny.tardinessMinutes === "number" && attAny.tardinessMinutes > 0) {
              tardinessMinutes += Math.round(attAny.tardinessMinutes);
            } else if (typeof att.variance === "number" && att.variance < 0) {
              tardinessMinutes += Math.round(Math.abs(att.variance) * 60);
            }
          }
          if (resolved.isUnjustifiedAbsence) {
            unexcusedAbsenceDays += 1;
          }
        });
      } else if (typeof (emp as any).workedHours === "number" && !isNaN((emp as any).workedHours)) {
        totalWorkedHours = Number((emp as any).workedHours);
      } else if ((paymentModel as string) === "HOURLY" || (emp as any).paymentModel === "HOURLY" || (emp as any).pay_regime === "HOURLY") {
        // DEF-9B-08: Hourly workers strictly require attendance or logged hours; unrecorded attendance = 0 worked hours
        totalWorkedHours = 0;
      } else {
        // Salaried / Fixed employees default to standard cycle quinzaine hours unless unexcused absence records exist
        totalWorkedHours = standardQuinzaineHours;
      }

      totalWorkedHours = Number(totalWorkedHours.toFixed(2));

      // Presence rules:
      // - If Total hours < absenceThresholdHours => Base - (Absent hours * Hourly rate)
      // - If Total hours > standardQuinzaineHours => Base + (Overtime hours * Hourly rate * Taux HS)
      // - If absenceThresholdHours <= Total hours <= standardQuinzaineHours => regular base salary, no penalty, no overtime bonus
      let overtimeHours = 0;
      let overtimePay = 0;
      let absenceHoursDeduction = 0;
      const tauxHS = policies.overtime?.normalRate ?? policies.overtimeRate150 ?? 1.5;

      const isHourlyModel =
        (paymentModel as string) === "HOURLY" ||
        (emp as any).paymentModel === "HOURLY" ||
        (emp as any).pay_regime === "HOURLY";
      const isExplicitAbsenceOnlyForSalaried =
        !isHourlyModel && empAttendance.length > 0 && totalWorkedHours === 0 && unexcusedAbsenceDays > 0;

      if (!isExplicitAbsenceOnlyForSalaried && totalWorkedHours < absenceThresholdHours) {
        const absentHours = Number((standardQuinzaineHours - totalWorkedHours).toFixed(2));
        absenceHoursDeduction = Math.round(absentHours * hourlyRate * 100) / 100;
      } else if (totalWorkedHours > standardQuinzaineHours) {
        overtimeHours = Number((totalWorkedHours - standardQuinzaineHours).toFixed(2));
        overtimePay = Math.round(overtimeHours * hourlyRate * tauxHS * 100) / 100;
      }

      // Penalties from attendance: tardiness and unexcused absences
      const dailyRate = Math.round(hourlyRate * 8 * 100) / 100;
      
      let tardinessPenalty = 0;
      if (tardinessMinutes > 0) {
        const lateFixedCents = policies.penalties?.lateFixedCents ?? policies.latePenaltyCents;
        if (lateFixedCents && lateFixedCents > 0) {
          const latesCount = empAttendance.filter((a) => a.status === "LATE").length || 1;
          tardinessPenalty = Math.round((lateFixedCents / 100) * latesCount * 100) / 100;
        } else {
          const mult = policies.tardinessPenaltyMultiplier || 1.0;
          tardinessPenalty = Math.round((tardinessMinutes / 60) * hourlyRate * mult * 100) / 100;
        }
      }

      let unexcusedAbsencePenalty = 0;
      if (unexcusedAbsenceDays > 0) {
        const absFixedCents = policies.penalties?.absencePerDayCents ?? policies.absencePenaltyCents;
        if (absFixedCents && absFixedCents > 0) {
          unexcusedAbsencePenalty = Math.round((absFixedCents / 100) * unexcusedAbsenceDays * 100) / 100;
        } else if (absenceHoursDeduction === 0) {
          unexcusedAbsencePenalty = Math.round(unexcusedAbsenceDays * dailyRate * 100) / 100;
        }
      }

      const manualPenalty = Number((emp as any).penalty || (emp as any).penalties || (emp as any).absencePenalties || 0);

      const totalPenalties = Math.round(
        (absenceHoursDeduction + unexcusedAbsencePenalty + tardinessPenalty + manualPenalty) * 100
      ) / 100;

      // Mandatory Log: [Payroll] Employee {empId}: penalties = {amount}
      console.debug(`[Payroll] Employee ${emp.id}: penalties = ${totalPenalties}`);

      console.debug(
        `[Payroll Forensics] Step 2 - Attendance for ${emp.id}: ` +
        `workedHours=${totalWorkedHours}h (standard ${standardQuinzaineHours}h, threshold ${absenceThresholdHours}h), ` +
        `overtimeHours=${overtimeHours}h, overtimePay=${overtimePay} HTG, ` +
        `absenceDeduction=${absenceHoursDeduction} HTG, tardinessPenalty=${tardinessPenalty} HTG, totalPenalties=${totalPenalties} HTG`
      );

      // 5. Commissions: Applied on GL sales for the period using historical CommissionEngine rates + currency isolation
      // DEF-9B-08: If no commission rate is defined in contract or policies, rate is strictly 0.00 (NO SYNTHETIC 5% FALLBACK).
      const cycleCurrency = String((cycle as any).currency || policies.currency || "HTG").trim().toUpperCase();
      let commissions = 0;
      let totalSales = 0;
      const defaultEmpCommissionRate = CommissionEngine.resolveCommissionRate(
        emp,
        undefined,
        cycle.endDate || cycle.startDate || undefined,
        policies.commissions?.defaultSalesRate ?? policies.defaultCommissionRate ?? 0
      );

      const empSalesTxs = ledgerTransactions.filter((tx) => {
        const st = String(tx.status || "").toUpperCase();
        if (
          st === "REVERSED" ||
          st === "CANCELLED" ||
          st === "CANCELED" ||
          st === "VOID" ||
          st === "PENDING" ||
          st === "REJECTED" ||
          st === "DRAFT"
        ) {
          return false;
        }
        const txCur = String((tx as any).currency || "HTG").trim().toUpperCase();
        if (txCur !== cycleCurrency) {
          return false;
        }
        const typeU = String(tx.type || "").toUpperCase();
        const catU = String((tx as any).category || "").toUpperCase();
        const isCommercialSale =
          typeU === "INCOME" ||
          typeU === "SALES" ||
          typeU === "REVENUE" ||
          catU === "SALE" ||
          catU === "SALES" ||
          catU === "SERVICE" ||
          catU === "SERVICES" ||
          catU === "REVENUE" ||
          catU === "VENTES" ||
          catU === "RETAIL_SALES";

        return (
          (tx.employeeId === emp.id ||
            tx.employee_id === emp.id ||
            (tx as any).employeeUid === emp.firebase_uid ||
            (tx as any).createdBy === emp.id) &&
          isCommercialSale &&
          (!cycle.startDate || tx.date >= cycle.startDate) &&
          (!cycle.endDate || tx.date <= cycle.endDate)
        );
      });
      totalSales = empSalesTxs.reduce(
        (acc, tx) => acc + (tx.amount || (tx.amount_cents ? tx.amount_cents / 100 : 0)),
        0
      );
      if (totalSales === 0 && (emp as any).salesVolume) {
        totalSales = Number((emp as any).salesVolume) || 0;
      } else if (totalSales === 0 && (emp as any).sales) {
        totalSales = Number((emp as any).sales) || 0;
      }

      if (paymentModel === "COMMISSION" || paymentModel === "HYBRID") {
        if (empSalesTxs.length > 0) {
          let rawComm = 0;
          for (const tx of empSalesTxs) {
            const txAmt = tx.amount || (tx.amount_cents ? tx.amount_cents / 100 : 0);
            const explicitComm =
              (tx as any).commission_amount ??
              (tx as any).commission ??
              (tx as any).metadata?.commissionSnapshot?.commissionAmount;
            if (explicitComm !== undefined && explicitComm !== null && Number.isFinite(Number(explicitComm))) {
              rawComm += Number(explicitComm);
            } else {
              const txDate = String(tx.date || cycle.startDate || "").substring(0, 10) || undefined;
              const matchedEmpContract = Array.isArray(options.employeeContracts)
                ? options.employeeContracts.find(
                    (c: any) =>
                      (c.employeeId === emp.id || c.employee_id === emp.id) &&
                      !["terminated", "expired", "cancelled", "archived"].includes(String(c.status || "").toLowerCase())
                  )
                : undefined;
              const txRate = CommissionEngine.resolveCommissionRate(
                emp,
                matchedEmpContract,
                txDate,
                policies.commissions?.defaultSalesRate ?? policies.defaultCommissionRate ?? 0
              );
              rawComm += txAmt * (txRate ?? 0);
            }
          }
          commissions = Math.round(rawComm * 100) / 100;
        } else {
          commissions = Math.round(totalSales * defaultEmpCommissionRate * 100) / 100;
        }
        if (commissions === 0 && (emp as any).commissions) {
          commissions = Number((emp as any).commissions) || 0;
        }

        console.debug(
          `[Payroll Forensics] Step 3 - Commissions for ${emp.id}: ` +
          `sales=${totalSales} ${cycleCurrency}, rate=${defaultEmpCommissionRate} (${Math.round(defaultEmpCommissionRate * 100)}%), ` +
          `commission=${commissions} ${cycleCurrency}`
        );
      }
      const commissionRate = defaultEmpCommissionRate;

      // 6. Bonuses / Primes according to policies
      const empBonuses = payrollBonuses.filter(
        (b) => (b.employeeId === emp.id || b.employee_id === emp.id) && b.status !== "REJECTED"
      );
      const totalBonuses = empBonuses.reduce(
        (acc, b) => acc + (b.amountCents ? b.amountCents / 100 : (b.bonus_amount_cents ? b.bonus_amount_cents / 100 : 0)),
        0
      );
      const totalPrimes = Math.round((overtimePay + (policies.defaultPrime || 0)) * 100) / 100;

      // 7. Salary Advances & Manual Deductions (Recouvrement des avances)
      const empAdvances = salaryAdvances.filter(
        (adv) =>
          (adv.employeeId === emp.id || (adv as any).employee_id === emp.id) &&
          (adv.status === "APPROVED" || adv.status === "ACTIVE" || adv.status === "PENDING" || !adv.status)
      );

      let totalAdvancesDeducted = 0;
      empAdvances.forEach((adv) => {
        const installment = adv.installmentAmountCents
          ? adv.installmentAmountCents / 100
          : adv.recovery_installment_cents
          ? adv.recovery_installment_cents / 100
          : (adv as any).installment_amount !== undefined
          ? (adv as any).installment_amount
          : adv.amountCents
          ? Math.round((adv.amountCents / 100) / (adv.installments || 1))
          : (adv as any).amount || 0;

        const remaining = adv.remainingCents !== undefined
          ? adv.remainingCents / 100
          : adv.balance_cents !== undefined
          ? adv.balance_cents / 100
          : (adv as any).remainingAmount !== undefined
          ? (adv as any).remainingAmount
          : (adv as any).balance !== undefined
          ? (adv as any).balance
          : adv.amountCents
          ? adv.amountCents / 100
          : (adv as any).amount || 0;

        const deduction = Math.min(installment, Math.max(0, remaining));
        totalAdvancesDeducted += deduction;
      });

      // Also check ledgerTransactions for advances not captured in salaryAdvances
      const empAdvanceLedgerTxs = ledgerTransactions.filter(
        (tx) =>
          (tx.employeeId === emp.id || (tx as any).employee_id === emp.id) &&
          (tx.type === "ADVANCE" || (tx as any).category === "ADVANCE" || (tx as any).account === "SALARY_ADVANCES") &&
          (tx.status === "POSTED" || (tx.status as any) === "APPROVED" || !tx.status)
      );
      if (empAdvances.length === 0 && empAdvanceLedgerTxs.length > 0) {
        empAdvanceLedgerTxs.forEach((tx) => {
          const amt = tx.amount || (tx.amount_cents ? tx.amount_cents / 100 : 0);
          totalAdvancesDeducted += amt;
        });
      }

      // Also check direct employee HR profile field if advances not found
      if (totalAdvancesDeducted === 0) {
        const empAdv = (emp as any).salary_advance ?? (emp as any).advance_balance ?? (emp as any).advances ?? (emp as any).advance;
        if (typeof empAdv === "number" && empAdv > 0) {
          totalAdvancesDeducted = empAdv;
        }
      }

      totalAdvancesDeducted = Math.round(totalAdvancesDeducted * 100) / 100;

      // Mandatory Log: [Payroll] Employee {empId}: advances = {amount}
      console.debug(`[Payroll] Employee ${emp.id}: advances = ${totalAdvancesDeducted}`);

      const empDeductions = payrollDeductions.filter(
        (d) => (d.employeeId === emp.id || (d as any).employee_id === emp.id) && d.status !== "REJECTED"
      );
      const totalManualDeductions = empDeductions.reduce(
        (acc, d) => acc + (d.amountCents ? d.amountCents / 100 : 0),
        0
      );

      // 8. Gross Pay: Base + Overtime/Primes + Commissions + Bonuses - Penalties
      let grossPay = quinzaineBase + overtimePay + commissions + totalBonuses - totalPenalties;
      grossPay = Math.max(0, Math.round(grossPay * 100) / 100);

      // 9. Taxes & Dual-Side Contributions (ONA/OFATMA + Insurances/Contributions)
      const hasDatedHistory = Array.isArray((taxConfig as any)?.history) && (taxConfig as any).history.length > 0;
      const effectiveTaxConfigForCycle = hasDatedHistory
        ? {
            ...taxConfig,
            ...policies,
            cnssRateEmployee: rates.cnssRateEmployee,
            cnssRateEmployer: rates.cnssRateEmployer,
            cnsRateEmployee: rates.cnsRateEmployee,
            cnsRateEmployer: rates.cnsRateEmployer,
            onaEnabled: (rates as any).onaEnabled,
            ofatmaEnabled: (rates as any).ofatmaEnabled,
            enableTaxes: isTaxesEnabled,
          }
        : { ...taxConfig, ...policies };
      const applyTaxes = isTaxesEnabled && !(emp as any).taxExempt && (paymentModel !== "COMMISSION" || Boolean(policies.applyTaxesToCommission));
      const dualResult = applyTaxes
        ? TaxPolicyEngine.calculateDualSideContributions(grossPay, effectiveTaxConfigForCycle, quinzaineBase)
        : {
            isTaxesEnabled: false,
            grossPay,
            onaEmployee: 0,
            onaEmployer: 0,
            ofatmaEmployee: 0,
            ofatmaEmployer: 0,
            additionalContributions: [],
            totalEmployeeDeductions: 0,
            totalEmployerContributions: 0,
            netPayBeforeAdvances: grossPay,
            totalEmployerPayrollCost: grossPay,
          };

      const cnssDeduction = dualResult.onaEmployee;
      const cnsDeduction = dualResult.ofatmaEmployee;
      const totalEmployeeDeductions = dualResult.totalEmployeeDeductions;
      const totalEmployerContributions = dualResult.totalEmployerContributions;
      const employerPayrollCost = dualResult.totalEmployerPayrollCost;

      // 10. Net Pay Calculation via unified Survival Floor engine (LOT 02B1-C)
      const survivalFloor = TaxPolicyEngine.getSurvivalFloorAmount(policies);
      const isSurvivalFloorActive = TaxPolicyEngine.isSurvivalFloorEnabled(policies);
      const floorEval = calculateUnifiedSurvivalFloor({
        grossCents: Math.round(grossPay * 100),
        netAfterStatutoryCents: Math.round((grossPay - totalEmployeeDeductions) * 100),
        advancesCents: Math.round(totalAdvancesDeducted * 100),
        voluntaryDeductionsCents: Math.round(totalManualDeductions * 100),
        currency: cycleCurrency,
        payRegime: paymentModel,
        hasValidContract: monthlyBaseSalary > 0 || paymentModel === "COMMISSION",
        policyEnabled: isSurvivalFloorActive && survivalFloor > 0,
        periodFloorCents: Math.round(survivalFloor * 100),
        eligibleRegimes: (policies as any).survivalFloorEligibleRegimes || ["FIXED", "HYBRID"],
      });

      const survivalFloorApplied = floorEval.applied;
      const survivalFloorSubsidyCents = floorEval.floorSubsidyCents;
      const netPay = floorEval.netPayableCents / 100;

      console.debug(
        `[Payroll Forensics] Step 4 - Summary for ${emp.id}: ` +
        `gross=${grossPay} HTG, employeeDeductions=${totalEmployeeDeductions} HTG (ONA=${cnssDeduction}, OFATMA=${cnsDeduction}), ` +
        `employerContributions=${totalEmployerContributions} HTG, employerCost=${employerPayrollCost} HTG, ` +
        `advances=${totalAdvancesDeducted} HTG, bonuses=${totalBonuses} HTG, ` +
        `net=${netPay} HTG (survivalFloorApplied=${survivalFloorApplied})`
      );

      return {
        id: `pr_${cycle.id}_${emp.id}`,
        cycleId: cycle.id,
        payroll_cycle_id: cycle.id,
        business_id: businessId,
        employeeId: emp.id,
        employee_id: emp.id,
        employeeName: emp.name || emp.displayName || "Employé",
        branch_id: emp.branchId || emp.branch_id || "MAIN",
        department_id: emp.departmentId || emp.department_id || "GEN",
        pay_profile: paymentModel,
        base_salary_cents: Math.round(quinzaineBase * 100),
        theoretical_quincena_base_cents: Math.round(quinzaineBase * 100),
        baseSalary: quinzaineBase,
        sales_cents: Math.round(totalSales * 100),
        salesHtg: totalSales,
        commission_rate_used: commissionRate,
        rate: paymentModel === "FIXED" ? "-" : `${Math.round(commissionRate * 100)}%`,
        commission_cents: Math.round(commissions * 100),
        commissions,
        worked_minutes: Math.round(totalWorkedHours * 60),
        workedHours: totalWorkedHours,
        overtimeHours,
        overtime_cents: Math.round(overtimePay * 100),
        overtimePayout: overtimePay,
        primes: totalPrimes,
        prime_cents: Math.round(totalPrimes * 100),
        penalties_cents: Math.round(totalPenalties * 100),
        penalties: totalPenalties,
        absencePenalties: totalPenalties,
        penalty: totalPenalties,
        bonuses_cents: Math.round(totalBonuses * 100),
        bonuses: totalBonuses,
        bonusesAddition: totalBonuses,
        gross_salary_cents: Math.round(grossPay * 100),
        grossSalary: grossPay,
        cnss_employee_cents: Math.round(cnssDeduction * 100),
        cnss_employer_cents: Math.round(dualResult.onaEmployer * 100),
        cns_employee_cents: Math.round(cnsDeduction * 100),
        cns_employer_cents: Math.round(dualResult.ofatmaEmployer * 100),
        employer_deductions_cents: Math.round(totalEmployerContributions * 100),
        employer_contributions_cents: Math.round(totalEmployerContributions * 100),
        manual_deductions_cents: Math.round(totalManualDeductions * 100),
        manualDeductions: totalManualDeductions,
        other_tax_employee_cents: Math.round(
          (dualResult.additionalContributions || []).reduce((sum, c) => sum + (c.employeeAmount || 0), 0) * 100
        ),
        onaEmployer: dualResult.onaEmployer,
        ofatmaEmployer: dualResult.ofatmaEmployer,
        cnssDeduction,
        cnsDeduction,
        employeeContributionsTotal: totalEmployeeDeductions,
        employerContributionsTotal: totalEmployerContributions,
        employerPayrollCostTotal: employerPayrollCost,
        additionalContributions: dualResult.additionalContributions,
        enableTaxes: isTaxesEnabled,
        onaEnabled: applyTaxes && Boolean((rates as any).onaEnabled ?? TaxPolicyEngine.isOnaEnabled(effectiveTaxConfigForCycle)),
        ofatmaEnabled: applyTaxes && Boolean((rates as any).ofatmaEnabled ?? TaxPolicyEngine.isOfatmaEnabled(effectiveTaxConfigForCycle)),
        onaEmployeeRate: rates.cnssRateEmployee,
        onaEmployerRate: rates.cnssRateEmployer,
        ofatmaEmployeeRate: rates.cnsRateEmployee,
        ofatmaEmployerRate: rates.cnsRateEmployer,
        currency: cycleCurrency,
        debts_deduction_cents: Math.round(totalAdvancesDeducted * 100),
        advancesTreated: totalAdvancesDeducted,
        advances: totalAdvancesDeducted,
        net_salary_cents: Math.round(netPay * 100),
        netPaid: netPay,
        protectionRuleEnforced: survivalFloorApplied,
        survival_floor_subsidy_cents: survivalFloorSubsidyCents,
        iri_status: IRI_IMPLEMENTATION_BLOCKED_BY_POLICY_DATA.STATUS,
        isExcluded: false,
        policyId: policies.policyId,
        policyVersion: policies.policyVersion || policies.version,
        status: "CALCULATED" as any,
        hashSignature: generateSignature(emp.id),
      } as unknown as PayrollRecord;
    });

    console.debug(`[PAYROLL_CALCULATION_SUCCEEDED] Cycle ${cycle.id} calculation completed with ${calculatedRecords.length} records generated.`);

    // Persist records
    if (options.onAddRecords) {
      options.onAddRecords(calculatedRecords);
    } else {
      for (const rec of calculatedRecords) {
        const ref = doc(db, "payroll_records", rec.id);
        await setDoc(
          ref,
          {
            ...rec,
            business_id: businessId,
            updated_at: serverTimestamp(),
          },
          { merge: true }
        );
      }
    }

    // Update cycle status & preserve canonical initiator identity (P0-B)
    const newStatus = options.targetStatus || "CALCULATED";
    const verifiedCalcUid = auth?.currentUser?.uid || options.currentUser?.id || undefined;
    const existingInitiator = (cycle as any).createdBy || cycle.generated_by || undefined;
    const initiatorUpdate: Record<string, any> = {
      ...(verifiedCalcUid ? { calculatedBy: verifiedCalcUid } : {}),
      ...(!existingInitiator && verifiedCalcUid ? { createdBy: verifiedCalcUid, generated_by: verifiedCalcUid } : {}),
    };
    if (options.onUpdateCycle) {
      options.onUpdateCycle(cycle.id, {
        status: newStatus as any,
        calculatedAt: new Date().toISOString(),
        business_id: businessId,
        ...initiatorUpdate,
      });
    } else {
      const cycleRef = doc(db, "payroll_cycles", cycle.id);
      await setDoc(
        cycleRef,
        {
          status: newStatus,
          calculatedAt: new Date().toISOString(),
          updated_at: serverTimestamp(),
          business_id: businessId,
          ...initiatorUpdate,
        },
        { merge: true }
      );
    }

    // Invalidate tenant payroll lock cache immediately after cycle status transition
    PayrollLockService.invalidateBusiness(businessId);

    // Emit event
    EventBus.publish(
      EventBus.createEvent({
        type: "PAYROLL_RUN_COMMITTED",
        businessId,
        module: "PAYROLL",
        aggregate: "PayrollCycle",
        payload: {
          cycleId: cycle.id,
          cycleName: cycle.cycleName || cycle.label,
          recordsCount: calculatedRecords.length,
          business_id: businessId,
        },
      })
    );

    if (options.onAddEvent) {
      options.onAddEvent({
        id: "ev_" + Math.random().toString(36).substring(2, 9),
        business_id: businessId,
        timestamp: new Date().toISOString(),
        type: "PAYROLL_RUN_COMMITTED",
        payload: {
          cycleId: cycle.id,
          cycleName: cycle.cycleName || cycle.label,
          recordsCount: calculatedRecords.length,
        },
        checksum: generateSignature(cycle.id),
      });
    }

    // Write Forensic Audit Log for Calculation
    try {
      const forensic = await ForensicLogRepository.createAndSignLog({
        business_id: businessId,
        actorId: options.currentUser?.id || "SYSTEM",
        userName: options.currentUser?.name || "SYSTEM",
        userRole: options.currentUser?.role || "SYSTEM",
        action: "PAYROLL_CYCLE_CALCULATED",
        details: `Cycle de paie calculé : ${cycle.cycleName || cycle.label || cycle.id}. ${calculatedRecords.length} bulletins générés.`,
        beforeState: { status: cycle.status },
        afterState: { status: newStatus, recordsCount: calculatedRecords.length },
        timestamp: new Date().toISOString(),
      });
      await ForensicLogRepository.writeForensicLog(forensic);
      if (options.onAddForensicLog) {
        options.onAddForensicLog(forensic);
      }
    } catch (fErr) {
      console.warn("[Payroll] Failed to write forensic log for calculation:", fErr);
    }

    return calculatedRecords;
  },

  /**
   * Seals a payroll cycle cryptographically with SHA-256 signature,
   * writes a signed forensic log, updates cycle & payslips status to SEALED,
   * posts General Ledger expense entries, and emits PAYROLL_CYCLE_SEALED event.
   */
  async sealPayrollCycle(
    cycle: PayrollCycle,
    records: PayrollRecord[],
    businessId: string,
    options: ProcessPayrollCycleOptions = {}
  ): Promise<void> {
    if (cycle.status === "SEALED") {
      throw new FinopsException(
        "CYCLE_ALREADY_SEALED",
        `Le cycle de paie "${cycle.cycleName || cycle.label || cycle.id}" est déjà scellé et immuable.`
      );
    }

    const initiatorId = cycle.generated_by || (cycle as any).createdBy || (cycle as any).calculatedBy;
    const actorId = options.currentUser?.id;
    if (actorId && initiatorId && actorId === initiatorId) {
      throw new FinopsException(
        "MAKER_CHECKER_VIOLATION",
        "Séparation des pouvoirs : la personne ayant initié ou calculé le cycle de paie ne peut pas effectuer son scellement ou son paiement."
      );
    }

    console.debug(`[Payroll] Sealing cycle ${cycle.id} cryptographically...`);

    const actorName = options.currentUser?.name || "";
    let sealedCycleResult: PayrollCycle;
    let glTransactions: LedgerTransaction[] = [];
    let sealSignature = "";

    if (options.firestoreAdmin) {
      const explicitRole = String(options.currentUser?.role || "").trim().toUpperCase();
      if (!actorId || !explicitRole || actorId === "SYSTEM" || explicitRole === "SYSTEM") {
        throw new FinopsException(
          "FORBIDDEN_SYSTEM_SEAL_BYPASS",
          "Le scellement serveur exige un utilisateur humain authentifié (aucun défaut SYSTEM autorisé)."
        );
      }
      const adminSealModulePath = "../../domains/payroll/services/PayrollSealingAdminService";
      const { PayrollSealingAdminService } = await import(/* @vite-ignore */ adminSealModulePath);
      const adminRes = await PayrollSealingAdminService.sealPayrollCycle({
        adminDb: options.firestoreAdmin,
        actor: {
          uid: actorId,
          email: (options.currentUser as any)?.email || "",
          name: actorName || actorId,
          role: explicitRole,
          business_id: businessId,
          branch_id: (options.currentUser as any)?.branch_id || (options.currentUser as any)?.branchId,
          accountStatus: "ACTIVE",
          isSuperAdmin: explicitRole === "SUPER_ADMIN"
        } as any,
        cycleId: cycle.id,
        idempotencyKey: `payroll_seal_${cycle.id}_${actorId}`,
        body: {
          businessId,
          branchId: (cycle as any).branchId || (cycle as any).branch_id,
          records
        }
      });
      sealedCycleResult = adminRes.cycle;
      glTransactions = adminRes.ledgerTransactions;
      sealSignature = adminRes.sealSignature;
    } else {
      // P0-2.12: Exclusive backend-owned atomic sealing (no Client SDK writes, errors propagate cleanly)
      const backendRes = await PayrollRepository.sealCycleBackend({
        cycleId: cycle.id,
        businessId,
        branchId: (cycle as any).branchId || (cycle as any).branch_id,
        records
      });
      sealedCycleResult = backendRes.cycle;
      glTransactions = backendRes.ledgerTransactions;
      sealSignature = backendRes.sealSignature;
    }

    const totalGross = records.reduce((acc, r) => acc + (r.grossSalary || (r.gross_salary_cents ? r.gross_salary_cents / 100 : 0)), 0);
    const totalNet = records.reduce((acc, r) => acc + (r.netPaid || (r.net_salary_cents ? r.net_salary_cents / 100 : 0)), 0);

    const forensicLog = await ForensicLogRepository.createAndSignLog({
      business_id: businessId,
      actorId: options.currentUser?.id || "SYSTEM",
      userName: actorName,
      userRole: options.currentUser?.role || "SYSTEM",
      action: "PAYROLL_CYCLE_SEALED",
      details: `Cycle de paie scellé atomiquement côté serveur. Total Brut: ${totalGross.toLocaleString()} HTG, Net: ${totalNet.toLocaleString()} HTG, Effectif: ${records.length}`,
      beforeState: { status: cycle.status },
      afterState: { status: "SEALED", totalGross, totalNet, recordsCount: records.length, sealSignature },
      timestamp: new Date().toISOString(),
    });

    const sealedRecords = records.map((rec) => ({
      ...rec,
      status: "SEALED" as any,
      hashSignature: rec.hashSignature || sealSignature || forensicLog.signature,
    }));

    // Notify state & event listeners ONLY AFTER confirmed backend persistence
    if (options.onAddTransaction) {
      glTransactions.forEach((tx) => options.onAddTransaction!(tx));
    }

    if (options.onUpdateCycle) {
      options.onUpdateCycle(cycle.id, {
        status: "SEALED",
        sealedAt: sealedCycleResult.sealedAt || new Date().toISOString(),
        sealedBy: sealedCycleResult.sealedBy || actorName,
        business_id: businessId,
      });
    }

    if (options.onAddRecords) {
      options.onAddRecords(sealedRecords);
    }

    if (options.onAddForensicLog) {
      options.onAddForensicLog(forensicLog);
    }

    // Immediately invalidate tenant payroll lock cache upon confirmed sealing
    PayrollLockService.invalidateBusiness(businessId);

    // Emit event over bus and handler
    EventBus.publish(
      EventBus.createEvent({
        type: "PAYROLL_CYCLE_SEALED",
        businessId,
        module: "PAYROLL",
        aggregate: "PayrollCycle",
        payload: {
          cycleId: cycle.id,
          cycleName: cycle.cycleName || cycle.label,
          totalGross,
          totalNet,
          recordsCount: records.length,
          signature: forensicLog.signature,
          business_id: businessId,
        },
      })
    );

    if (options.onAddEvent) {
      options.onAddEvent({
        id: "ev_seal_" + Math.random().toString(36).substring(2, 9),
        business_id: businessId,
        timestamp: new Date().toISOString(),
        type: "PAYROLL_CYCLE_SEALED",
        payload: {
          cycleId: cycle.id,
          signature: forensicLog.signature,
          totalGross,
          totalNet,
        },
        checksum: forensicLog.signature,
      });
    }

    console.debug(`[Payroll] Cycle ${cycle.id} successfully SEALED with signature ${forensicLog.signature}`);
  },

  /**
   * Creates a full reversal (contre-passation) of a SEALED payroll cycle.
   * - Preserves the sealed cycle and historical audit trail (does not delete or destroy original).
   * - Generates an inverse balanced GL journal entry (swapping debit & credit accounts).
   * - Creates a new DRAFT cycle representing the reversal with identical period.
   * - For each payslip of the sealed cycle, creates an inverse payslip (negative gross, net, deductions, tax, employer contributions).
   * - Marks original cycle with isReversed: true, reversedAt, reversedBy, reversalCycleId.
   * - Generates a signed forensic audit log for PAYROLL_CYCLE_REVERSED.
   * - Emits PAYROLL_CYCLE_REVERSED runtime event.
   */
  async reversePayrollCycle(
    cycle: PayrollCycle,
    records: PayrollRecord[],
    businessId: string,
    options: ProcessPayrollCycleOptions & { reason?: string } = {}
  ): Promise<{ reversalCycle: PayrollCycle; reversalRecords: PayrollRecord[]; recoveryProposals?: EmployeeReceivable[] }> {
    if (cycle.status !== "SEALED") {
      throw new FinopsException(
        "CYCLE_NOT_SEALED",
        `Seul un cycle scellé (SEALED) peut faire l'objet d'une contre-passation. Statut actuel: ${cycle.status}`
      );
    }

    // ENG-05: Idempotency Protection
    if (cycle.isReversed || (cycle as any).reversalCycleId) {
      throw new FinopsException(
        "CYCLE_ALREADY_REVERSED",
        `[IdempotencyViolation] Le cycle de paie ${cycle.id} a déjà fait l'objet d'une contre-passation.`
      );
    }

    // ENG-05: Segregation of Duties / Maker-Checker Check
    const actorId = options.currentUser?.id || "SYSTEM";
    const actorRole = options.currentUser?.role;
    const initiatorId = cycle.generated_by || (cycle as any).createdBy || (cycle as any).sealedBy;

    if (
      actorId !== "SYSTEM" &&
      initiatorId &&
      actorId === initiatorId &&
      actorRole &&
      ["SENIOR_TELLER", "HEAD_TELLER", "MANAGER", "ACCOUNTANT"].includes(actorRole)
    ) {
      throw new FinopsException(
        "SEGREGATION_OF_DUTIES_VIOLATION",
        `[SegregationOfDutiesViolation] L'utilisateur '${actorId}' (${actorRole}) ayant initié le cycle ${cycle.id} ne peut pas exécuter lui-même la contre-passation (Règle Maker-Checker).`
      );
    }

    console.debug(`[Payroll] Reversing sealed cycle ${cycle.id}... Reason: ${options.reason || "Non spécifié"}`);

    const now = new Date().toISOString();
    const actorName = options.currentUser?.name || "SYSTEM";
    const reason = options.reason || "Contre-passation et annulation comptable du cycle scellé";

    let reversalCycle: PayrollCycle;
    let reversalRecords: PayrollRecord[];
    let reversalTransactions: LedgerTransaction[] = [];
    let recoveryProposals: EmployeeReceivable[] = [];

    if (options.firestoreAdmin) {
      const adminModulePath = "../../domains/payroll/services/PayrollReversalAdminService";
      const { PayrollReversalAdminService } = await import(/* @vite-ignore */ adminModulePath);
      const adminRes = await PayrollReversalAdminService.reversePayrollCycle({
        adminDb: options.firestoreAdmin,
        actor: {
          uid: actorId,
          email: (options.currentUser as any)?.email || "",
          name: actorName,
          role: actorRole || "SYSTEM",
          business_id: businessId,
          branch_id: (options.currentUser as any)?.branch_id || (options.currentUser as any)?.branchId,
          accountStatus: "ACTIVE",
          isSuperAdmin: actorRole === "SUPER_ADMIN"
        } as any,
        cycleId: cycle.id,
        idempotencyKey: `payroll_rev_${cycle.id}_${actorId}`,
        body: {
          businessId,
          branchId: (cycle as any).branchId || (cycle as any).branch_id,
          reason,
          records,
          ledgerTransactions: options.ledgerTransactions
        }
      });
      reversalCycle = adminRes.reversalCycle;
      reversalRecords = adminRes.reversalRecords;
      reversalTransactions = adminRes.reversalTransactions;
      recoveryProposals = adminRes.recoveryProposals;
    } else {
      // P0-2.11: Exclusive backend-owned atomic reversal (no Client SDK writes, errors propagate cleanly)
      const backendRes = await PayrollRepository.reverseCycleBackend({
        cycleId: cycle.id,
        businessId,
        branchId: (cycle as any).branchId || (cycle as any).branch_id,
        reason,
        records,
        ledgerTransactions: options.ledgerTransactions
      });
      reversalCycle = backendRes.reversalCycle;
      reversalRecords = backendRes.reversalRecords;
      reversalTransactions = backendRes.reversalTransactions;
      recoveryProposals = backendRes.recoveryProposals;
    }

    const reversalCycleId = reversalCycle.id;
    const forensicLog = await ForensicLogRepository.createAndSignLog({
      business_id: businessId,
      actorId,
      userName: actorName,
      userRole: options.currentUser?.role || "SYSTEM",
      action: "PAYROLL_CYCLE_REVERSED",
      details: `Contre-passation atomique du cycle scellé ${cycle.id} (${cycle.cycleName || cycle.label}). Nouveau cycle DRAFT: ${reversalCycleId}. Motif: ${reason}`,
      beforeState: { cycleId: cycle.id, status: "SEALED", isReversed: false },
      afterState: {
        originalCycleId: cycle.id,
        reversalCycleId,
        status: "SEALED",
        isReversed: true,
        reversalRecordsCount: reversalRecords.length,
        recoveryProposalsCount: recoveryProposals.length
      },
      timestamp: now,
    });

    // Mutate local cycle object only AFTER confirmed backend persistence
    cycle.isReversed = true;
    (cycle as any).reversalCycleId = reversalCycleId;
    (cycle as any).reversedAt = now;
    (cycle as any).reversedBy = actorName;
    (cycle as any).reversalReason = reason;

    // 6. Notify callbacks
    if (options.onAddCycle) {
      options.onAddCycle(reversalCycle);
    }
    if (options.onUpdateCycle) {
      options.onUpdateCycle(cycle.id, {
        isReversed: true,
        reversalCycleId,
        reversedAt: now,
        reversedBy: actorName,
        reversalReason: reason,
      } as any);
    }
    if (options.onAddRecords) {
      options.onAddRecords(reversalRecords);
    }
    if (options.onAddTransaction) {
      reversalTransactions.forEach((tx) => options.onAddTransaction!(tx));
    }
    if (options.onAddForensicLog) {
      options.onAddForensicLog(forensicLog);
    }

    // Immediately invalidate tenant payroll lock cache upon confirmed reversal
    PayrollLockService.invalidateBusiness(businessId);

    // 7. Emit events
    EventBus.publish(
      EventBus.createEvent({
        type: "PAYROLL_CYCLE_REVERSED",
        businessId,
        module: "PAYROLL",
        aggregate: "PayrollCycle",
        payload: {
          originalCycleId: cycle.id,
          reversalCycleId,
          cycleName: cycle.cycleName || cycle.label,
          recordsCount: reversalRecords.length,
          recoveryProposalsCount: recoveryProposals.length,
          signature: forensicLog.signature,
          reason,
          business_id: businessId,
        },
      })
    );

    if (options.onAddEvent) {
      options.onAddEvent({
        id: "ev_rev_" + Math.random().toString(36).substring(2, 9),
        business_id: businessId,
        timestamp: now,
        type: "PAYROLL_CYCLE_REVERSED",
        payload: {
          originalCycleId: cycle.id,
          reversalCycleId,
          signature: forensicLog.signature,
          reason,
        },
        checksum: forensicLog.signature,
      });
    }

    console.debug(`[Payroll] Sealed cycle ${cycle.id} reversed successfully -> new draft ${reversalCycleId}`);
    return { reversalCycle, reversalRecords, recoveryProposals };
  },

  /**
   * GATE 12 — Deterministic Pre-Payroll Attendance Integrity Audit.
   * Detects incomplete sessions, flagged sessions, pending offline reviews, and
   * discrepancies between attendance_records and attendance_logs without mutating any locked cycle.
   */
  auditAttendanceForCycle(params: {
    cycle: Pick<PayrollCycle, "id" | "startDate" | "endDate" | "status">;
    attendanceRecords: AttendanceRecord[];
    attendanceLogs?: AttendanceRecord[];
    rules?: AttendanceRulesExtended | null;
    todayDateStr?: string;
  }): {
    cycleId: string;
    isCycleLocked: boolean;
    hasBlockingAnomalies: boolean;
    incompleteSessions: Array<{ id: string; employeeId: string; date: string; reason: string }>;
    flaggedSessions: Array<{ id: string; employeeId: string; date: string; reason: string }>;
    pendingReviewSessions: Array<{ id: string; employeeId: string; date: string; reason: string }>;
    openInProgressSessions: Array<{ id: string; employeeId: string; date: string; reason: string }>;
    sourceDiscrepancies: Array<{ id: string; employeeId: string; date: string; field: string; recordValue: any; logValue: any }>;
    summary: {
      totalEvaluated: number;
      blockingCount: number;
      discrepancyCount: number;
    };
  } {
    const { cycle, attendanceRecords, attendanceLogs = [], rules } = params;
    const todayStr = params.todayDateStr || getTodayInBusinessTimezone(rules?.timezone);
    const cycleStatus = String(cycle.status || "").toUpperCase();
    const isCycleLocked =
      cycleStatus === "LOCKED" || cycleStatus === "SEALED" || cycleStatus === "PAID";

    const inRange = (r: AttendanceRecord) => {
      const d = String(r.date || "").slice(0, 10);
      if (cycle.startDate && d && d < cycle.startDate) return false;
      if (cycle.endDate && d && d > cycle.endDate) return false;
      return true;
    };

    const scopedRecords = (attendanceRecords || []).filter(inRange);
    const scopedLogs = (attendanceLogs || []).filter(inRange);

    const incompleteSessions: Array<{ id: string; employeeId: string; date: string; reason: string }> = [];
    const flaggedSessions: Array<{ id: string; employeeId: string; date: string; reason: string }> = [];
    const pendingReviewSessions: Array<{ id: string; employeeId: string; date: string; reason: string }> = [];
    const openInProgressSessions: Array<{ id: string; employeeId: string; date: string; reason: string }> = [];

    for (const rec of scopedRecords) {
      const resolved = resolvePayrollAttendanceDay(rec, todayStr, rules);
      if (!resolved.hasBlockingAnomaly) continue;
      const item = {
        id: rec.id,
        employeeId: rec.employeeId,
        date: rec.date,
        reason: resolved.anomalyReason || "ATTENDANCE_ANOMALY"
      };
      if (resolved.effectiveStatus === "FLAGGED") {
        flaggedSessions.push(item);
      } else if (resolved.effectiveStatus === "INCOMPLETE") {
        incompleteSessions.push(item);
      } else if (resolved.effectiveStatus === "PENDING_REVIEW") {
        pendingReviewSessions.push(item);
      } else if (resolved.effectiveStatus === "IN_PROGRESS") {
        openInProgressSessions.push(item);
      }
    }

    const sourceDiscrepancies: Array<{
      id: string;
      employeeId: string;
      date: string;
      field: string;
      recordValue: any;
      logValue: any;
    }> = [];

    if (scopedLogs.length > 0) {
      const recMap = new Map(scopedRecords.map((r) => [r.id, r]));
      const logMap = new Map(scopedLogs.map((l) => [l.id, l]));
      for (const [id, rec] of recMap.entries()) {
        const log = logMap.get(id);
        if (!log) continue;
        if (String(rec.status || "") !== String(log.status || "")) {
          sourceDiscrepancies.push({
            id,
            employeeId: rec.employeeId,
            date: rec.date,
            field: "status",
            recordValue: rec.status,
            logValue: log.status
          });
        }
        if (Math.abs(Number(rec.realHours || 0) - Number(log.realHours || 0)) > 0.01) {
          sourceDiscrepancies.push({
            id,
            employeeId: rec.employeeId,
            date: rec.date,
            field: "realHours",
            recordValue: rec.realHours,
            logValue: log.realHours
          });
        }
      }
    }

    const blockingCount =
      incompleteSessions.length +
      flaggedSessions.length +
      pendingReviewSessions.length +
      openInProgressSessions.length;

    return {
      cycleId: cycle.id,
      isCycleLocked,
      hasBlockingAnomalies: blockingCount > 0 || sourceDiscrepancies.length > 0,
      incompleteSessions,
      flaggedSessions,
      pendingReviewSessions,
      openInProgressSessions,
      sourceDiscrepancies,
      summary: {
        totalEvaluated: scopedRecords.length,
        blockingCount,
        discrepancyCount: sourceDiscrepancies.length
      }
    };
  }
};
