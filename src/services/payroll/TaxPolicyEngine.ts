/**
 * FINOPS ERP — Tax Policy & Compliance SSOT Engine
 * 
 * Centralized authority for tax policies, statutory deductions (ONA / OFATMA),
 * survival floor guarantees, and attendance eligibility requirements.
 * Ensures consistent behavior across Payroll Runs, BI Analytics, Reports & PDF generation.
 */

import { STATUTORY_TAX_RATES, SURVIVAL_FLOOR_HTG } from "../../constants/finance";

export interface TaxRates {
  onaEmployee: number;
  onaEmployer: number;
  ofatmaEmployee: number;
  ofatmaEmployer: number;
  enabled: boolean;
  onaEnabled?: boolean;
  ofatmaEnabled?: boolean;
  resolutionStates?: {
    onaEmployee: "VALID_VALUE" | "VALID_ZERO" | "STATUTORY_DEFAULT";
    onaEmployer: "VALID_VALUE" | "VALID_ZERO" | "STATUTORY_DEFAULT";
    ofatmaEmployee: "VALID_VALUE" | "VALID_ZERO" | "STATUTORY_DEFAULT";
    ofatmaEmployer: "VALID_VALUE" | "VALID_ZERO" | "STATUTORY_DEFAULT";
  };
}

export interface ContributionRuleItem {
  id: string;
  name: string;
  category: "TAX" | "PENSION" | "HEALTH" | "INSURANCE" | "RETIREMENT" | "GOVERNMENT" | "LOCAL" | "OTHER" | string;
  employeeRate?: number;
  employerRate?: number;
  employeeFixedAmount?: number;
  employerFixedAmount?: number;
  calculationBase?: "GROSS_PAY" | "BASE_SALARY" | "ELIGIBLE_EARNINGS" | string;
  enabled?: boolean;
  status?: "ACTIVE" | "INACTIVE" | string;
  effectiveFrom?: string;
  effectiveTo?: string;
  policyVersion?: number;
  description?: string;
  employeeAmount?: number;
  employerAmount?: number;
}

export interface DualSideContributionResult {
  isTaxesEnabled: boolean;
  grossPay: number;
  onaEmployee: number;
  onaEmployer: number;
  ofatmaEmployee: number;
  ofatmaEmployer: number;
  additionalContributions: ContributionRuleItem[];
  totalEmployeeDeductions: number;
  totalEmployerContributions: number;
  netPayBeforeAdvances: number;
  totalEmployerPayrollCost: number;
}

export interface SocialTaxResult {
  isTaxesEnabled: boolean;
  onaEmployee: number;
  onaEmployer: number;
  ofatmaEmployee: number;
  ofatmaEmployer: number;
  totalEmployeeTaxes: number;
  totalEmployerTaxes: number;
}

export interface ResolvedTaxPolicy {
  isSocialTaxEnabled: boolean;
  isSurvivalFloorEnabled: boolean;
  survivalFloorAmount: number;
  isAttendanceRequired: boolean;
  taxRates: TaxRates;
}

export class TaxPolicyEngine {
  /**
   * Determine whether social taxes (ONA / OFATMA) are active for a given configuration source.
   * Priority is given to explicit user toggles (enable_social_taxes, enableTaxes).
   */
  static isSocialTaxEnabled(source?: any): boolean {
    if (typeof source === "boolean") {
      return source;
    }
    if (!source || typeof source !== "object") {
      return true; // Default statutory compliance if unconfigured
    }

    // 1. Direct flags on root object or nested canonical policy
    if (source.socialContributions?.enabled !== undefined) {
      return Boolean(source.socialContributions.enabled);
    }
    if (source.enable_social_taxes !== undefined) {
      return Boolean(source.enable_social_taxes);
    }
    if (source.enableSocialTaxes !== undefined) {
      return Boolean(source.enableSocialTaxes);
    }
    if (source.enableTaxes !== undefined) {
      return Boolean(source.enableTaxes);
    }
    if (source.isTaxesEnabled !== undefined) {
      return Boolean(source.isTaxesEnabled);
    }
    if (source.taxesEnabled !== undefined) {
      return Boolean(source.taxesEnabled);
    }

    // 2. Settings.payroll or source.payroll
    const payroll = source.payroll || source.settings?.payroll;
    if (payroll) {
      if (payroll.socialContributions?.enabled !== undefined) {
        return Boolean(payroll.socialContributions.enabled);
      }
      if (payroll.enable_social_taxes !== undefined) {
        return Boolean(payroll.enable_social_taxes);
      }
      if (payroll.enableSocialTaxes !== undefined) {
        return Boolean(payroll.enableSocialTaxes);
      }
      if (payroll.enableTaxes !== undefined) {
        return Boolean(payroll.enableTaxes);
      }
      if (payroll.taxes?.enabled !== undefined) {
        return Boolean(payroll.taxes.enabled);
      }
      if (payroll.isTaxesEnabled !== undefined) {
        return Boolean(payroll.isTaxesEnabled);
      }
      if (payroll.taxesEnabled !== undefined) {
        return Boolean(payroll.taxesEnabled);
      }
    }

    // 3. Settings.payroll_policies or source.payroll_policies / payrollPolicies / payrollPolicy
    const policies =
      source.payroll_policies ||
      source.payrollPolicies ||
      source.payrollPolicy ||
      source.settings?.payroll_policies ||
      source.settings?.payrollPolicies ||
      source.settings?.payrollPolicy;
    if (policies) {
      if (policies.socialContributions?.enabled !== undefined) {
        return Boolean(policies.socialContributions.enabled);
      }
      if (policies.enable_social_taxes !== undefined) {
        return Boolean(policies.enable_social_taxes);
      }
      if (policies.enableSocialTaxes !== undefined) {
        return Boolean(policies.enableSocialTaxes);
      }
      if (policies.enableTaxes !== undefined) {
        return Boolean(policies.enableTaxes);
      }
      if (policies.isTaxesEnabled !== undefined) {
        return Boolean(policies.isTaxesEnabled);
      }
      if (policies.taxesEnabled !== undefined) {
        return Boolean(policies.taxesEnabled);
      }
    }

    // 4. Tax Configuration
    const taxConfig = source.tax_config || source.taxConfig || source.settings?.tax_config || source.settings?.taxConfig;
    if (taxConfig) {
      if (taxConfig.enableTaxes !== undefined) {
        return Boolean(taxConfig.enableTaxes);
      }
      if (taxConfig.enabled !== undefined) {
        return Boolean(taxConfig.enabled);
      }
      if (taxConfig.enable_social_taxes !== undefined) {
        return Boolean(taxConfig.enable_social_taxes);
      }
      if (taxConfig.taxesEnabled !== undefined) {
        return Boolean(taxConfig.taxesEnabled);
      }
    }

    // 5. Raw taxes property
    if (source.taxes?.enabled !== undefined) {
      return Boolean(source.taxes.enabled);
    }

    // 6. Generic settings object fallback
    if (source.settings) {
      return this.isSocialTaxEnabled(source.settings);
    }

    return true;
  }

  /**
   * Independent toggle check for ONA (Office National d'Assurance-Vieillesse).
   * Respects master social tax toggle first, then ONA-specific flags.
   */
  static isOnaEnabled(source?: any): boolean {
    if (!this.isSocialTaxEnabled(source)) {
      return false;
    }
    if (!source || typeof source !== "object") {
      return true;
    }

    const candidates = [
      source.onaEnabled,
      source.ona_enabled,
      source.socialContributions?.cnssOna?.enabled,
      source.payroll?.onaEnabled,
      source.payroll?.ona_enabled,
      source.payroll?.taxes?.onaEnabled,
      source.payroll?.socialContributions?.cnssOna?.enabled,
      source.payroll_policies?.onaEnabled,
      source.payroll_policies?.ona_enabled,
      source.payroll_policies?.socialContributions?.cnssOna?.enabled,
      source.payrollPolicies?.onaEnabled,
      source.payrollPolicies?.socialContributions?.cnssOna?.enabled,
      source.payrollPolicy?.socialContributions?.cnssOna?.enabled,
      source.tax_config?.onaEnabled,
      source.taxConfig?.onaEnabled,
      source.settings?.payroll?.onaEnabled,
      source.settings?.payroll?.taxes?.onaEnabled,
      source.settings?.payroll_policies?.onaEnabled,
      source.settings?.tax_config?.onaEnabled,
    ];

    for (const val of candidates) {
      if (val !== undefined) {
        return Boolean(val);
      }
    }

    const rawTaxes =
      source.payroll?.taxes?.additionalTaxes ||
      source.taxes?.additionalTaxes ||
      source.tax_config?.additionalTaxes ||
      source.additionalTaxes;
    if (Array.isArray(rawTaxes)) {
      const onaRule = rawTaxes.find((t: any) => t?.id === "tax_cnss");
      if (onaRule && onaRule.enabled !== undefined) {
        return Boolean(onaRule.enabled) && onaRule.status !== "INACTIVE";
      }
    }

    if (source.settings) {
      return this.isOnaEnabled(source.settings);
    }

    return true;
  }

  /**
   * Independent toggle check for OFATMA (Assurance Accidents, Maladie & Maternité).
   * Respects master social tax toggle first, then OFATMA-specific flags.
   */
  static isOfatmaEnabled(source?: any): boolean {
    if (!this.isSocialTaxEnabled(source)) {
      return false;
    }
    if (!source || typeof source !== "object") {
      return true;
    }

    const candidates = [
      source.ofatmaEnabled,
      source.ofatma_enabled,
      source.socialContributions?.ofatmaCns?.enabled,
      source.payroll?.ofatmaEnabled,
      source.payroll?.ofatma_enabled,
      source.payroll?.taxes?.ofatmaEnabled,
      source.payroll?.socialContributions?.ofatmaCns?.enabled,
      source.payroll_policies?.ofatmaEnabled,
      source.payroll_policies?.ofatma_enabled,
      source.payroll_policies?.socialContributions?.ofatmaCns?.enabled,
      source.payrollPolicies?.ofatmaEnabled,
      source.payrollPolicies?.socialContributions?.ofatmaCns?.enabled,
      source.payrollPolicy?.socialContributions?.ofatmaCns?.enabled,
      source.tax_config?.ofatmaEnabled,
      source.taxConfig?.ofatmaEnabled,
      source.settings?.payroll?.ofatmaEnabled,
      source.settings?.payroll?.taxes?.ofatmaEnabled,
      source.settings?.payroll_policies?.ofatmaEnabled,
      source.settings?.tax_config?.ofatmaEnabled,
    ];

    for (const val of candidates) {
      if (val !== undefined) {
        return Boolean(val);
      }
    }

    const rawTaxes =
      source.payroll?.taxes?.additionalTaxes ||
      source.taxes?.additionalTaxes ||
      source.tax_config?.additionalTaxes ||
      source.additionalTaxes;
    if (Array.isArray(rawTaxes)) {
      const ofatmaRule = rawTaxes.find((t: any) => t?.id === "tax_ofatma" || t?.id === "tax_cns");
      if (ofatmaRule && ofatmaRule.enabled !== undefined) {
        return Boolean(ofatmaRule.enabled) && ofatmaRule.status !== "INACTIVE";
      }
    }

    if (source.settings) {
      return this.isOfatmaEnabled(source.settings);
    }

    return true;
  }

  /**
   * Determine whether the statutory survival floor (plancher de survie) is active.
   */
  static isSurvivalFloorEnabled(source?: any): boolean {
    if (typeof source === "boolean") {
      return source;
    }
    if (!source || typeof source !== "object") {
      return true;
    }

    if (source.enable_survival_floor !== undefined) {
      return Boolean(source.enable_survival_floor);
    }
    if (source.enableSurvivalFloor !== undefined) {
      return Boolean(source.enableSurvivalFloor);
    }
    if (source.survivalFloor?.enabled !== undefined) {
      return Boolean(source.survivalFloor.enabled);
    }

    const payroll = source.payroll || source.settings?.payroll;
    if (payroll) {
      if (payroll.survivalFloor?.enabled !== undefined) {
        return Boolean(payroll.survivalFloor.enabled);
      }
      if (payroll.enable_survival_floor !== undefined) {
        return Boolean(payroll.enable_survival_floor);
      }
      if (payroll.enableSurvivalFloor !== undefined) {
        return Boolean(payroll.enableSurvivalFloor);
      }
    }

    const policies = source.payroll_policies || source.payrollPolicies || source.settings?.payroll_policies;
    if (policies) {
      if (policies.survivalFloor?.enabled !== undefined) {
        return Boolean(policies.survivalFloor.enabled);
      }
      if (policies.enable_survival_floor !== undefined) {
        return Boolean(policies.enable_survival_floor);
      }
      if (policies.enableSurvivalFloor !== undefined) {
        return Boolean(policies.enableSurvivalFloor);
      }
    }

    return true;
  }

  /**
   * Get configured or statutory survival floor threshold in HTG.
   */
  static getSurvivalFloorAmount(source?: any): number {
    const rawVal =
      source?.survivalFloorHTG ??
      source?.survival_floor_htg ??
      (typeof source?.survivalFloor === "number" ? source.survivalFloor : source?.survivalFloor?.minimumNetHTG) ??
      source?.payroll?.survivalFloorHTG ??
      source?.payroll?.survival_floor_htg ??
      source?.payroll_policies?.survivalFloorHTG ??
      source?.payroll_policies?.survivalFloor?.minimumNetHTG ??
      source?.settings?.payroll?.survival_floor_htg;

    const num = Number(rawVal);
    return !isNaN(num) && num >= 0 && rawVal !== null && rawVal !== undefined && rawVal !== "" ? num : SURVIVAL_FLOOR_HTG;
  }

  /**
   * Determine whether attendance records are strictly required to include an employee in payroll runs.
   */
  static isAttendanceRequiredForPayroll(source?: any): boolean {
    if (typeof source === "boolean") {
      return source;
    }
    if (!source || typeof source !== "object") {
      return true;
    }

    if (source.attendance?.excludeWithoutRecords !== undefined) {
      return Boolean(source.attendance.excludeWithoutRecords);
    }
    if (source.require_attendance_for_payroll !== undefined) {
      return Boolean(source.require_attendance_for_payroll);
    }
    if (source.requireAttendanceForPayroll !== undefined) {
      return Boolean(source.requireAttendanceForPayroll);
    }

    const payroll = source.payroll || source.settings?.payroll;
    if (payroll) {
      if (payroll.attendance?.excludeWithoutRecords !== undefined) {
        return Boolean(payroll.attendance.excludeWithoutRecords);
      }
      if (payroll.require_attendance_for_payroll !== undefined) {
        return Boolean(payroll.require_attendance_for_payroll);
      }
      if (payroll.requireAttendanceForPayroll !== undefined) {
        return Boolean(payroll.requireAttendanceForPayroll);
      }
    }

    const policies = source.payroll_policies || source.payrollPolicies || source.settings?.payroll_policies;
    if (policies) {
      if (policies.attendance?.excludeWithoutRecords !== undefined) {
        return Boolean(policies.attendance.excludeWithoutRecords);
      }
      if (policies.require_attendance_for_payroll !== undefined) {
        return Boolean(policies.require_attendance_for_payroll);
      }
      if (policies.requireAttendanceForPayroll !== undefined) {
        return Boolean(policies.requireAttendanceForPayroll);
      }
    }

    return false;
  }

  /**
   * Resolve tax rates for employee and employer.
   * Preserves configured percentages while reporting whether taxes are enabled.
   */
  static getTaxRates(source?: any): TaxRates {
    const masterEnabled = this.isSocialTaxEnabled(source);
    const onaActive = masterEnabled && this.isOnaEnabled(source);
    const ofatmaActive = masterEnabled && this.isOfatmaEnabled(source);
    const anySocialActive = onaActive || ofatmaActive;

    const parseRate = (val: any, fallback: number): { rate: number; state: "VALID_VALUE" | "VALID_ZERO" | "STATUTORY_DEFAULT" } => {
      if (val === undefined || val === null || val === "" || (typeof val === "number" && isNaN(val))) {
        return { rate: fallback, state: "STATUTORY_DEFAULT" };
      }
      const n = Number(val);
      if (isNaN(n) || n < 0) return { rate: fallback, state: "STATUTORY_DEFAULT" };
      const parsed = n > 1 ? n / 100 : n;
      if (parsed === 0) {
        return { rate: 0, state: "VALID_ZERO" };
      }
      return { rate: parsed, state: "VALID_VALUE" };
    };

    const policies = source?.payroll_policies || source?.payrollPolicies || source?.settings?.payroll_policies || source?.payroll || source;

    const onaEmp = parseRate(
      policies?.socialContributions?.cnssOna?.employeeRate ?? policies?.onaEmployeeRate ?? policies?.tax_cnss_employee ?? policies?.cnssRateEmployee,
      STATUTORY_TAX_RATES.ONA.EMPLOYEE_RATE
    );
    const onaEmpr = parseRate(
      policies?.socialContributions?.cnssOna?.employerRate ?? policies?.onaEmployerRate ?? policies?.tax_cnss_employer ?? policies?.cnssRateEmployer,
      STATUTORY_TAX_RATES.ONA.EMPLOYER_RATE
    );
    const ofatmaEmp = parseRate(
      policies?.socialContributions?.ofatmaCns?.employeeRate ?? policies?.ofatmaEmployeeRate ?? policies?.tax_cns_employee ?? policies?.cnsRateEmployee,
      STATUTORY_TAX_RATES.OFATMA.EMPLOYEE_RATE
    );
    const ofatmaEmpr = parseRate(
      policies?.socialContributions?.ofatmaCns?.employerRate ?? policies?.ofatmaEmployerRate ?? policies?.tax_cns_employer ?? policies?.cnsRateEmployer,
      STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT
    );

    return {
      enabled: anySocialActive,
      onaEnabled: onaActive,
      ofatmaEnabled: ofatmaActive,
      onaEmployee: onaActive ? onaEmp.rate : 0,
      onaEmployer: onaActive ? onaEmpr.rate : 0,
      ofatmaEmployee: ofatmaActive ? ofatmaEmp.rate : 0,
      ofatmaEmployer: ofatmaActive ? ofatmaEmpr.rate : 0,
      resolutionStates: {
        onaEmployee: onaEmp.state,
        onaEmployer: onaEmpr.state,
        ofatmaEmployee: ofatmaEmp.state,
        ofatmaEmployer: ofatmaEmpr.state,
      },
    };
  }

  /**
   * Pure mathematical calculation of ONA and OFATMA social taxes for a gross salary.
   * If taxes are disabled, returns all zeros.
   */
  static calculateSocialTaxes(grossHtg: number, source?: any): SocialTaxResult {
    const rates = this.getTaxRates(source);
    if (!rates.enabled || grossHtg <= 0) {
      return {
        isTaxesEnabled: false,
        onaEmployee: 0,
        onaEmployer: 0,
        ofatmaEmployee: 0,
        ofatmaEmployer: 0,
        totalEmployeeTaxes: 0,
        totalEmployerTaxes: 0,
      };
    }

    const onaEmployee = Math.round(grossHtg * rates.onaEmployee * 100) / 100;
    const onaEmployer = Math.round(grossHtg * rates.onaEmployer * 100) / 100;
    const ofatmaEmployee = Math.round(grossHtg * rates.ofatmaEmployee * 100) / 100;
    const ofatmaEmployer = Math.round(grossHtg * rates.ofatmaEmployer * 100) / 100;

    return {
      isTaxesEnabled: true,
      onaEmployee,
      onaEmployer,
      ofatmaEmployee,
      ofatmaEmployer,
      totalEmployeeTaxes: Math.round((onaEmployee + ofatmaEmployee) * 100) / 100,
      totalEmployerTaxes: Math.round((onaEmployer + ofatmaEmployer) * 100) / 100,
    };
  }

  /**
   * Phase 13 SSOT: Calculate dual-sided payroll contributions & insurances.
   * Employee contributions are payroll deductions that reduce net pay.
   * Employer contributions are payroll costs that DO NOT reduce employee net pay.
   */
  static calculateDualSideContributions(
    grossHtg: number,
    source?: any,
    baseSalaryHtg?: number
  ): DualSideContributionResult {
    const masterEnabled = this.isSocialTaxEnabled(source);
    if (!masterEnabled || grossHtg <= 0) {
      return {
        isTaxesEnabled: false,
        grossPay: grossHtg,
        onaEmployee: 0,
        onaEmployer: 0,
        ofatmaEmployee: 0,
        ofatmaEmployer: 0,
        additionalContributions: [],
        totalEmployeeDeductions: 0,
        totalEmployerContributions: 0,
        netPayBeforeAdvances: grossHtg,
        totalEmployerPayrollCost: grossHtg,
      };
    }

    const rates = this.getTaxRates(source);
    const onaEmployee = Math.round(grossHtg * rates.onaEmployee * 100) / 100;
    const onaEmployer = Math.round(grossHtg * rates.onaEmployer * 100) / 100;
    const ofatmaEmployee = Math.round(grossHtg * rates.ofatmaEmployee * 100) / 100;
    const ofatmaEmployer = Math.round(grossHtg * rates.ofatmaEmployer * 100) / 100;

    let totalEmployeeDeductions = onaEmployee + ofatmaEmployee;
    let totalEmployerContributions = onaEmployer + ofatmaEmployer;

    // Extract custom additional taxes / insurance rules
    const rawTaxes =
      source?.payroll?.taxes?.additionalTaxes ||
      source?.taxes?.additionalTaxes ||
      source?.tax_config?.additionalTaxes ||
      source?.payroll_policies?.additionalTaxes ||
      source?.additionalTaxes ||
      [];

    const processedItems: ContributionRuleItem[] = [];

    if (Array.isArray(rawTaxes)) {
      for (const rule of rawTaxes) {
        // Skip statutory rules if they are handled directly above (tax_cnss, tax_cns, tax_ofatma)
        if (rule.id === "tax_cnss" || rule.id === "tax_cns" || rule.id === "tax_ofatma") {
          continue;
        }

        const isRuleActive = rule.enabled !== false && rule.status !== "INACTIVE";
        if (!isRuleActive) continue;

        const base = rule.calculationBase === "BASE_SALARY" && typeof baseSalaryHtg === "number" && baseSalaryHtg > 0
          ? baseSalaryHtg
          : grossHtg;

        let empAmount = 0;
        if (typeof rule.employeeRate === "number" && rule.employeeRate > 0) {
          empAmount += Math.round(base * (rule.employeeRate / 100) * 100) / 100;
        }
        if (typeof rule.employeeFixedAmount === "number" && rule.employeeFixedAmount > 0) {
          empAmount += rule.employeeFixedAmount;
        }

        let emprAmount = 0;
        if (typeof rule.employerRate === "number" && rule.employerRate > 0) {
          emprAmount += Math.round(base * (rule.employerRate / 100) * 100) / 100;
        }
        if (typeof rule.employerFixedAmount === "number" && rule.employerFixedAmount > 0) {
          emprAmount += rule.employerFixedAmount;
        }

        totalEmployeeDeductions += empAmount;
        totalEmployerContributions += emprAmount;

        processedItems.push({
          id: rule.id || `contrib_${Math.random().toString(36).substring(2, 7)}`,
          name: rule.name || "Cotisation",
          category: rule.category || "OTHER",
          employeeRate: rule.employeeRate || 0,
          employerRate: rule.employerRate || 0,
          employeeFixedAmount: rule.employeeFixedAmount || 0,
          employerFixedAmount: rule.employerFixedAmount || 0,
          calculationBase: rule.calculationBase || "GROSS_PAY",
          enabled: true,
          employeeAmount: empAmount,
          employerAmount: emprAmount,
        });
      }
    }

    totalEmployeeDeductions = Math.round(totalEmployeeDeductions * 100) / 100;
    totalEmployerContributions = Math.round(totalEmployerContributions * 100) / 100;

    const netPayBeforeAdvances = Math.max(0, Math.round((grossHtg - totalEmployeeDeductions) * 100) / 100);
    const totalEmployerPayrollCost = Math.round((grossHtg + totalEmployerContributions) * 100) / 100;

    return {
      isTaxesEnabled: Boolean(rates.enabled || processedItems.length > 0),
      grossPay: grossHtg,
      onaEmployee,
      onaEmployer,
      ofatmaEmployee,
      ofatmaEmployer,
      additionalContributions: processedItems,
      totalEmployeeDeductions,
      totalEmployerContributions,
      netPayBeforeAdvances,
      totalEmployerPayrollCost,
    };
  }

  /**
   * Helper to get rates formatted as employeeOnaRate, etc.
   */
  static resolveRates(source?: any): {
    employeeOnaRate: number;
    employerOnaRate: number;
    employeeOfatmaRate: number;
    employerOfatmaRate: number;
  } {
    const rates = this.getTaxRates(source);
    return {
      employeeOnaRate: rates.onaEmployee,
      employerOnaRate: rates.onaEmployer,
      employeeOfatmaRate: rates.ofatmaEmployee,
      employerOfatmaRate: rates.ofatmaEmployer,
    };
  }

  /**
   * Helper to resolve the full operational policy object.
   */
  static resolvePolicy(source?: any): ResolvedTaxPolicy {
    return {
      isSocialTaxEnabled: this.isSocialTaxEnabled(source),
      isSurvivalFloorEnabled: this.isSurvivalFloorEnabled(source),
      survivalFloorAmount: this.getSurvivalFloorAmount(source),
      isAttendanceRequired: this.isAttendanceRequiredForPayroll(source),
      taxRates: this.getTaxRates(source),
    };
  }
}
