import { z } from "zod";
import { STATUTORY_TAX_RATES, SURVIVAL_FLOOR_HTG } from "../constants/finance";

export const PayrollPolicySchema = z.object({
  id: z.string().optional(),
  policyId: z.string().optional(),
  businessId: z.string().optional(),
  business_id: z.string().optional(),
  tenantId: z.string().optional(),

  version: z.number().int().min(1).default(1),
  versionLabel: z.string().optional(),
  status: z.enum(["DRAFT", "ACTIVE", "SUPERSEDED"]).default("ACTIVE"),

  effectiveFrom: z.string(), // YYYY-MM-DD
  effectiveTo: z.string().nullable().optional(),

  // Cycle & Frequency
  frequency: z.enum(["WEEKLY", "BIWEEKLY", "MONTHLY"]).default("BIWEEKLY"),
  currency: z.enum(["HTG", "USD"]).default("HTG"),
  standardHoursPerCycle: z.number().min(0).max(744).default(96),
  attendanceToleranceHours: z.number().min(0).max(744).default(94),
  workingDaysBasis: z.number().min(1).max(31).default(22),

  // Overtime & Penalties
  overtime: z.object({
    normalRate: z.number().min(1.0).max(3.0).default(1.5),
    holidayRate: z.number().min(1.0).max(4.0).default(2.0),
  }).default({ normalRate: 1.5, holidayRate: 2.0 }),

  penalties: z.object({
    lateFixedCents: z.number().min(0).default(0),
    absencePerDayCents: z.number().min(0).default(0),
  }).default({ lateFixedCents: 0, absencePerDayCents: 0 }),

  // Social Contributions
  socialContributions: z.object({
    enabled: z.boolean().default(true),
    cnssOna: z.object({
      enabled: z.boolean().optional().default(true),
      employeeRate: z.number().min(0).max(0.5).default(STATUTORY_TAX_RATES.ONA.EMPLOYEE_RATE),
      employerRate: z.number().min(0).max(0.5).default(STATUTORY_TAX_RATES.ONA.EMPLOYER_RATE),
    }).default({ enabled: true, employeeRate: STATUTORY_TAX_RATES.ONA.EMPLOYEE_RATE, employerRate: STATUTORY_TAX_RATES.ONA.EMPLOYER_RATE }),
    ofatmaCns: z.object({
      enabled: z.boolean().optional().default(true),
      employeeRate: z.number().min(0).max(0.5).default(STATUTORY_TAX_RATES.OFATMA.EMPLOYEE_RATE),
      employerRate: z.number().min(0).max(0.5).default(STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT),
    }).default({ enabled: true, employeeRate: STATUTORY_TAX_RATES.OFATMA.EMPLOYEE_RATE, employerRate: STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT }),
  }).default({
    enabled: true,
    cnssOna: { enabled: true, employeeRate: STATUTORY_TAX_RATES.ONA.EMPLOYEE_RATE, employerRate: STATUTORY_TAX_RATES.ONA.EMPLOYER_RATE },
    ofatmaCns: { enabled: true, employeeRate: STATUTORY_TAX_RATES.OFATMA.EMPLOYEE_RATE, employerRate: STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT },
  }),

  // Commissions
  commissions: z.object({
    defaultSalesRate: z.number().min(0).max(1.0).default(0),
  }).default({ defaultSalesRate: 0 }),

  // Survival Floor Protection (P1-B1: disabled by default until formal business/regulatory approval)
  survivalFloor: z.object({
    enabled: z.boolean().default(false),
    minimumNetHTG: z.number().min(0).default(SURVIVAL_FLOOR_HTG),
  }).default({ enabled: false, minimumNetHTG: SURVIVAL_FLOOR_HTG }),

  // Attendance Exclusion
  attendance: z.object({
    excludeWithoutRecords: z.boolean().default(true),
  }).default({ excludeWithoutRecords: true }),

  // Resolution Mode
  resolution: z.object({
    mode: z.enum(["STRICT", "CUSTOM"]).default("STRICT"),
  }).default({ mode: "STRICT" }),

  reason: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
});

export type PayrollPolicyInput = z.input<typeof PayrollPolicySchema>;
export type PayrollPolicy = z.infer<typeof PayrollPolicySchema>;

export interface PolicyResolutionResult<T = any> {
  status: "RESOLVED" | "INVALID" | "NOT_EFFECTIVE" | "NO_DATA";
  value: T;
  source: "EMPLOYEE_OVERRIDE" | "TENANT_POLICY" | "GLOBAL_POLICY" | "SYSTEM_DEFAULT";
  version?: number | string;
  effectiveFrom?: string;
  effectiveTo?: string | null;
  policyId?: string;
}
