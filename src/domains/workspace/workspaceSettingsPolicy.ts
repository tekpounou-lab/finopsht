import {
  canRecordCommercialSales,
  canRecordCommercialServices,
  normalizeRole,
} from "../rbac/operationalProfilePolicy";
import {
  EffectiveWorkspaceControls,
  WorkspaceControlsSettings,
  WorkspaceControlsSettingsSchema,
  WorkspaceFeatureOverride,
} from "../../types/workspace";

export type WorkspaceCommercialMode = "SALE" | "SERVICE" | "EXPENSE_CLAIM";

export interface WorkspaceAccessEvaluationInput {
  role: unknown;
  operationalProfile: unknown;
  rawProfileConflict?: boolean;
  controls: EffectiveWorkspaceControls;
  mode: WorkspaceCommercialMode;
  allowExecutiveRoleBypass?: boolean;
}

export interface WorkspaceAccessDecision {
  allowed: boolean;
  code: string;
  reason: string;
}

const WORKSPACE_SETTINGS_MANAGER_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "OWNER_ADMIN",
  "ADMIN",
  "MANAGER",
]);

const EXPENSE_CLAIM_SUBMIT_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "OWNER_ADMIN",
  "ADMIN",
  "MANAGER",
  "ACCOUNTANT",
  "SUPERVISOR",
  "HR_MANAGER",
  "PAYROLL_MANAGER",
  "TEAM_LEADER",
  "EMPLOYEE",
  "JUNIOR_TELLER",
  "SENIOR_TELLER",
  "HEAD_TELLER",
  "MASTER_HEAD_TELLER",
  "TELLER",
]);

const EXPENSE_CLAIM_DECISION_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "OWNER_ADMIN",
  "ADMIN",
  "MANAGER",
  "ACCOUNTANT",
]);

export function canManageWorkspaceSettingsRole(rawRole: unknown): boolean {
  const role = normalizeRole(rawRole);
  return Boolean(role && WORKSPACE_SETTINGS_MANAGER_ROLES.has(role));
}

export function canDecideExpenseClaimRole(rawRole: unknown): boolean {
  const role = normalizeRole(rawRole);
  return Boolean(role && EXPENSE_CLAIM_DECISION_ROLES.has(role));
}

export function canSubmitExpenseClaimRole(rawRole: unknown): boolean {
  const role = normalizeRole(rawRole);
  if (!role || role === "AUDITOR") return false;
  return EXPENSE_CLAIM_SUBMIT_ROLES.has(role);
}

/**
 * Extracts and normalizes WorkspaceControlsSettings safely from a business_settings document.
 */
export function extractWorkspaceControlsSettings(rawBusinessSettings: any): WorkspaceControlsSettings {
  const raw =
    rawBusinessSettings?.workspace_controls ||
    rawBusinessSettings?.workspaceControls ||
    rawBusinessSettings?.settings?.workspace_controls ||
    rawBusinessSettings ||
    {};

  const parsed = WorkspaceControlsSettingsSchema.safeParse({
    sales_enabled: raw?.sales_enabled !== undefined ? Boolean(raw.sales_enabled) : true,
    services_enabled: raw?.services_enabled !== undefined ? Boolean(raw.services_enabled) : true,
    expense_claims_enabled:
      raw?.expense_claims_enabled !== undefined ? Boolean(raw.expense_claims_enabled) : true,
    branchOverrides:
      raw?.branchOverrides && typeof raw.branchOverrides === "object" ? raw.branchOverrides : {},
    employeeOverrides:
      raw?.employeeOverrides && typeof raw.employeeOverrides === "object"
        ? raw.employeeOverrides
        : {},
    updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : undefined,
    updatedBy: typeof raw?.updatedBy === "string" ? raw.updatedBy : undefined,
    updatedByName: typeof raw?.updatedByName === "string" ? raw.updatedByName : undefined,
    updatedByRole: typeof raw?.updatedByRole === "string" ? raw.updatedByRole : undefined,
  });

  if (parsed.success) {
    return parsed.data;
  }

  return {
    sales_enabled: true,
    services_enabled: true,
    expense_claims_enabled: true,
    branchOverrides: {},
    employeeOverrides: {},
  };
}

/**
 * Resolves effective feature flags for an employee/branch with deterministic precedence:
 * employeeOverride -> branchOverride -> global flag -> default(true).
 * Note: This only determines admin availability; RBAC + operational profile ALWAYS enforce security first.
 */
export function resolveEffectiveWorkspaceControls(
  rawBusinessSettings: any,
  context?: { branchId?: string | null; employeeId?: string | null }
): EffectiveWorkspaceControls {
  const cfg = extractWorkspaceControlsSettings(rawBusinessSettings);
  const branchId = context?.branchId?.trim() || "";
  const employeeId = context?.employeeId?.trim() || "";

  const branchOvr: WorkspaceFeatureOverride | undefined = branchId
    ? cfg.branchOverrides?.[branchId]
    : undefined;
  const empOvr: WorkspaceFeatureOverride | undefined = employeeId
    ? cfg.employeeOverrides?.[employeeId]
    : undefined;

  const resolveKey = (
    key: "sales_enabled" | "services_enabled" | "expense_claims_enabled"
  ): {
    value: boolean;
    source: "EMPLOYEE_OVERRIDE" | "BRANCH_OVERRIDE" | "GLOBAL" | "DEFAULT";
  } => {
    if (typeof empOvr?.[key] === "boolean") {
      return { value: Boolean(empOvr[key]), source: "EMPLOYEE_OVERRIDE" };
    }
    if (typeof branchOvr?.[key] === "boolean") {
      return { value: Boolean(branchOvr[key]), source: "BRANCH_OVERRIDE" };
    }
    if (typeof cfg[key] === "boolean") {
      return { value: Boolean(cfg[key]), source: "GLOBAL" };
    }
    return { value: true, source: "DEFAULT" };
  };

  const sales = resolveKey("sales_enabled");
  const services = resolveKey("services_enabled");
  const expenses = resolveKey("expense_claims_enabled");

  return {
    sales_enabled: sales.value,
    services_enabled: services.value,
    expense_claims_enabled: expenses.value,
    sources: {
      sales_enabled: sales.source,
      services_enabled: services.source,
      expense_claims_enabled: expenses.source,
    },
  };
}

/**
 * Single Source of Truth combining strict RBAC + operationalProfilePolicy + admin toggles.
 * Admin toggles can NEVER grant a capability forbidden by RBAC or operational profile.
 */
export function evaluateWorkspaceCommercialAccess(
  input: WorkspaceAccessEvaluationInput
): WorkspaceAccessDecision {
  const role = normalizeRole(input.role);
  if (!role) {
    return {
      allowed: false,
      code: "UNAUTHENTICATED_OR_MISSING_ROLE",
      reason: "Rôle utilisateur manquant ou invalide (fail-closed).",
    };
  }

  if (role === "AUDITOR") {
    return {
      allowed: false,
      code: "AUDITOR_READ_ONLY",
      reason: "Le rôle AUDITOR est strictement en lecture seule.",
    };
  }

  const profileInput = input.rawProfileConflict ? "__CONFLICT__" : input.operationalProfile;
  const allowExecutiveRoleBypass = input.allowExecutiveRoleBypass === true;

  if (input.mode === "SALE") {
    const rbac = canRecordCommercialSales(role, profileInput, {
      allowLegacyBarberAlias: true,
      allowExecutiveRoleBypass,
    });
    if (!rbac.allowed) {
      return {
        allowed: false,
        code: rbac.code,
        reason: rbac.reason,
      };
    }
    if (!input.controls.sales_enabled) {
      return {
        allowed: false,
        code: "WORKSPACE_SALES_DISABLED",
        reason: "La saisie de ventes est désactivée pour votre périmètre par l'administration.",
      };
    }
    return {
      allowed: true,
      code: rbac.code,
      reason: rbac.reason,
    };
  }

  if (input.mode === "SERVICE") {
    const rbac = canRecordCommercialServices(role, profileInput, {
      allowLegacyBarberAlias: true,
      allowExecutiveRoleBypass,
    });
    if (!rbac.allowed) {
      return {
        allowed: false,
        code: rbac.code,
        reason: rbac.reason,
      };
    }
    if (!input.controls.services_enabled) {
      return {
        allowed: false,
        code: "WORKSPACE_SERVICES_DISABLED",
        reason: "La saisie de prestations de services est désactivée pour votre périmètre par l'administration.",
      };
    }
    return {
      allowed: true,
      code: rbac.code,
      reason: rbac.reason,
    };
  }

  // EXPENSE_CLAIM
  if (!canSubmitExpenseClaimRole(role)) {
    return {
      allowed: false,
      code: "FORBIDDEN_EXPENSE_CLAIM_ROLE",
      reason: `Le rôle [${role}] n'est pas autorisé à soumettre une note de frais.`,
    };
  }
  if (!input.controls.expense_claims_enabled) {
    return {
      allowed: false,
      code: "WORKSPACE_EXPENSE_CLAIMS_DISABLED",
      reason: "La déclaration des notes de frais est désactivée pour votre périmètre par l'administration.",
    };
  }
  return {
    allowed: true,
    code: "ALLOWED_EXPENSE_CLAIM",
    reason: "Déclaration de note de frais autorisée.",
  };
}

/**
 * Returns the canonical calendar date (YYYY-MM-DD) in Haiti (America/Port-au-Prince) timezone.
 */
export function getHaitiLocalDate(now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Port-au-Prince",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
}
