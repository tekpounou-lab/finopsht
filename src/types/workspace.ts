import { z } from "zod";

export type WorkspaceFeatureKey =
  | "sales_enabled"
  | "services_enabled"
  | "expense_claims_enabled";

export const WorkspaceFeatureOverrideSchema = z.object({
  sales_enabled: z.boolean().optional(),
  services_enabled: z.boolean().optional(),
  expense_claims_enabled: z.boolean().optional(),
  updatedAt: z.string().optional(),
  updatedBy: z.string().optional(),
  updatedByName: z.string().optional(),
  reason: z.string().optional(),
});

export type WorkspaceFeatureOverride = z.infer<typeof WorkspaceFeatureOverrideSchema>;

export const WorkspaceControlsSettingsSchema = z.object({
  sales_enabled: z.boolean().default(true),
  services_enabled: z.boolean().default(true),
  expense_claims_enabled: z.boolean().default(true),
  branchOverrides: z.record(z.string(), WorkspaceFeatureOverrideSchema).default({}),
  employeeOverrides: z.record(z.string(), WorkspaceFeatureOverrideSchema).default({}),
  updatedAt: z.string().optional(),
  updatedBy: z.string().optional(),
  updatedByName: z.string().optional(),
  updatedByRole: z.string().optional(),
});

export type WorkspaceControlsSettings = z.infer<typeof WorkspaceControlsSettingsSchema>;

export interface EffectiveWorkspaceControls {
  sales_enabled: boolean;
  services_enabled: boolean;
  expense_claims_enabled: boolean;
  sources: {
    sales_enabled: "EMPLOYEE_OVERRIDE" | "BRANCH_OVERRIDE" | "GLOBAL" | "DEFAULT";
    services_enabled: "EMPLOYEE_OVERRIDE" | "BRANCH_OVERRIDE" | "GLOBAL" | "DEFAULT";
    expense_claims_enabled: "EMPLOYEE_OVERRIDE" | "BRANCH_OVERRIDE" | "GLOBAL" | "DEFAULT";
  };
}

export interface WorkspaceSettingsChangeLog {
  id: string;
  business_id: string;
  scope: "GLOBAL" | "BRANCH" | "EMPLOYEE";
  targetId?: string;
  targetLabel?: string;
  actorUid: string;
  actorName: string;
  actorRole: string;
  changedAt: string;
  oldValue: Record<string, any>;
  newValue: Record<string, any>;
  reason?: string;
}

export type ExpenseClaimStatus = "DRAFT" | "PENDING" | "APPROVED" | "REJECTED" | "POSTED";

export interface ExpenseClaim {
  id: string;
  business_id: string;
  branchId: string;
  departmentId?: string;
  employeeId: string;
  employeeUid?: string;
  employeeEmail?: string;
  employeeName: string;
  title?: string;
  description: string;
  category: string;
  amount: number;
  amount_cents: number;
  currency: "HTG" | "USD";
  expenseDate: string; // YYYY-MM-DD
  receiptRef?: string;
  status: ExpenseClaimStatus;
  submittedAt?: string;
  reviewedAt?: string;
  reviewedByUid?: string;
  reviewedByName?: string;
  reviewedByRole?: string;
  rejectionReason?: string;
  postedAt?: string;
  postedByUid?: string;
  postedByName?: string;
  ledgerTransactionId?: string;
  createdAt: string;
  updatedAt: string;
  createdByUid: string;
}

export type PayrollSimulationState =
  | "ESTIMATION_EN_COURS"
  | "CALCULE_MOTEUR_PAIE"
  | "PAIE_CLOTUREE";

export interface PayrollSimulationCurrencyBreakdown {
  currency: "HTG" | "USD";
  payRegime: "FIXED" | "COMMISSION" | "HYBRID";
  frequency: "WEEKLY" | "BIWEEKLY" | "MONTHLY";
  state: PayrollSimulationState;
  periodStart: string;
  periodEnd: string;
  periodLabel: string;
  cycleId?: string;
  baseSalary: number;
  attributedSalesTotal: number;
  commissionEligibleSalesTotal: number;
  excludedSalesCount: number;
  commissionsEarned: number;
  effectiveCommissionRateDisplay: string;
  bonusesAndPrimes: number;
  overtimePay: number;
  penalties: number;
  grossPay: number;
  approvedExpensesReimbursement: number;
  postedExpensesReimbursement: number;
  pendingExpensesCount: number;
  advancesDeducted: number;
  manualDeductions: number;
  statutoryDeductions: {
    taxesEnabled: boolean;
    onaEnabled: boolean;
    ofatmaEnabled: boolean;
    onaEmployeeRate: number;
    onaEmployerRate: number;
    ofatmaEmployeeRate: number;
    ofatmaEmployerRate: number;
    onaEmployee: number;
    ofatmaEmployee: number;
    totalEmployeeDeductions: number;
    onaEmployer: number;
    ofatmaEmployer: number;
    totalEmployerContributions: number;
  };
  survivalFloorApplied: boolean;
  survivalFloorAmount: number;
  netPayEstimate: number;
  totalWithApprovedExpenses: number;
}
