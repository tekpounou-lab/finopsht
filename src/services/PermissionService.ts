import { FeatureMatrix } from "../repositories";
import { finopsEventOrchestrator } from "./finopsEventOrchestrator";
import { auth } from "../lib/firebase";
import { normalizeSaasModuleId } from "../constants/saasModules";
import { DEFAULT_SUBSCRIPTION_PLANS } from "../constants/subscriptionPlans";
import {
  EffectiveTenantEntitlements,
  QuotaKey,
  checkModuleEntitlement,
  checkQuotaAllowance,
  normalizeCanonicalPlanId,
} from "./billing/SaaSEntitlementEngine";

export type FeatureFlagState = "ENABLED" | "DISABLED" | "BETA" | "ENTERPRISE_ONLY" | "HIDDEN" | "COMING_SOON" | "DEPRECATED";

export interface LicenseCheckResult {
  exceeded: boolean;
  limit: number;
  usage: number;
  message?: string;
}

export const SUPER_ADMIN_SYSTEM_MODULES = [
  "platform",
  "tenants",
  "plans",
  "licences",
  "security",
  "health",
  "system_health",
  "reliability",
  "resilience_dlq",
  "dlq",
  "recovery",
  "disaster_recovery",
  "forensic"
];

export const PLATFORM_CAPABILITIES = new Set([
  "delete_business", 
  "manage_system_config", 
  "force_unseal_payroll", 
  "manage_global_tax", 
  "superadmin_access",
  "approve_business",
  "reject_business",
  "toggle_tenant_status",
  "manage_licensing",
  "upgrade_plan",
  "manage_plans",
  "manage_subscriptions",
  "view_all_businesses",
  "manage_global_payment_methods",
  "system_health",
  "reliability_dlq",
  "disaster_recovery",
  "forensic_audit",
  "global_audit",
  "platform.access",
  "tenants.view",
  "tenants.manage",
  "plans.manage",
  "licenses.manage",
  "security.platform_view"
]);

/**
 * Explicit canonical allowlist of legitimate ERP tenant capabilities.
 * Any capability NOT present in this set (or in PLATFORM_CAPABILITIES for SUPER_ADMIN)
 * MUST fail closed (DENY) for all non-SUPER_ADMIN roles.
 */
export const TENANT_ERP_CAPABILITIES = new Set([
  // Staff & Employees
  "view_employees",
  "manage_employees",
  "invite_employees",
  "delete_employees",
  "employees.suspend",
  "employee.suspend",
  "employees.reactivate",
  "employee.reactivate",
  "employee.create",
  "employee.update",
  "employee.import",
  "employee.delete",
  "employee.view",
  "employee.read",
  "staff.view",
  "staff.read",

  // Structure / Branches / Departments
  "manage_branches",
  "create_branch",
  "branch.create",
  "branch.update",
  "manage_departments",
  "create_department",
  "department.create",
  "department.update",
  "manage_tenant_profile",

  // Payroll
  "view_payroll",
  "manage_payroll",
  "lock_payroll",
  "validate_payroll",
  "payroll.view",
  "payroll.view_own",
  "payroll.read",
  "payroll.calculate",
  "payroll.approve",
  "payroll.lock",

  // Attendance
  "view_attendance",
  "manage_attendance",
  "log_attendance",
  "override_attendance",
  "attendance.view",
  "attendance.read",
  "attendance.log",
  "attendance.record_self",
  "attendance.record_others",
  "attendance.manage",
  "attendance.delegate_others",
  "attendance.override",
  "attendance.approve",

  // Leaves & Planning
  "view_leaves",
  "request_leaves",
  "manage_leaves",
  "leave.request",
  "leave.create",
  "leaves.request",
  "leave.manage",
  "leaves.manage",
  "view_planning",
  "manage_planning",
  "planning.read",
  "planning.view",
  "planning.write",
  "planning.manage",

  // Accounting & Ledger
  "view_ledger",
  "write_ledger",
  "view_accounting",
  "accounting.view",
  "accounting.read",
  "chart_of_accounts.view",
  "accounting.coa.view",
  "ledger.view",
  "ledger.read",
  "ledger.write",
  "journal.create_draft",
  "journal.edit_draft",
  "journal.post",
  "journal.reverse",
  "ledger.reverse",
  "reverse_ledger",
  "journal.delete",
  "ledger.delete",
  "accounting.period.close",
  "period.close",

  // CRM, Leads, Invoices
  "manage_crm",
  "crm.view",
  "crm.read",
  "crm.write",
  "leads.view",
  "leads.read",
  "leads.write",
  "prospects.view",
  "prospects.read",
  "prospects.write",
  "proformas.view",
  "proformas.read",
  "proformas.write",
  "manage_invoices",
  "invoices.view",
  "invoices.read",
  "invoices.write",
  "invoice_template.view",
  "invoice_template.write",

  // Documents & Employee Space
  "view_documents",
  "manage_documents",
  "documents.read",
  "documents.write",
  "documents.delete",
  "view_employee_space",
  "employeespace.view",

  // Settings & Administration within Tenant
  "manage_settings",
  "business.settings",
  "settings.write",
  "manage_tenant_settings",
  "manage_tenant_users",
  "view_tenant_financials",

  // BI & AI Assistant (Subject to Subscription Entitlements)
  "read_bi",
  "bi.read",
  "use_aicfo",
  "aicfo.use",

  // Observability & Audit within Tenant
  "observability.view",
  "observability.read",
  "view_audit_logs",
  "security.view",
  "audit.read",
  "view_reports",
  "export_reports",
  "reports.export",
  "view_dashboard",

  // Cash & Till Operations
  "cash.view",
  "cash.operate",
  "cash.transfer",
  "cash.supervise",
  "transfer.approve",
  "transfer.reject"
]);

export const TENANT_ANALYTICS_READER_ROLES: ReadonlySet<string> = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "MANAGER",
  "OWNER_ADMIN",
  "ACCOUNTANT",
  "AUDITOR",
  "DIRECTOR",
  "HR_MANAGER",
  "HR_PAYROLL",
]);

/**
 * Canonical client-side mirror of Firestore Rules `isTenantAnalyticsReader(bizId)`.
 * Single source of truth for gating tenant-wide analytics & business_snapshots access.
 * Strictly returns false for EMPLOYEE, teller roles, and unknown/empty roles (fail-closed).
 */
export function isTenantAnalyticsReaderRole(role?: string | null): boolean {
  if (!role || typeof role !== "string") return false;
  return TENANT_ANALYTICS_READER_ROLES.has(role.trim().toUpperCase());
}

/**
 * Canonical client-side mirror of Firestore Rules `isTenantPayrollOrHrReader(bizId)`.
 * Single source of truth for gating tenant-wide HR/payroll collections
 * (salary_advances, payroll_bonuses, payroll_deductions, payroll_cycles, etc.).
 */
export const TENANT_PAYROLL_HR_READER_ROLES: ReadonlySet<string> = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "MANAGER",
  "OWNER_ADMIN",
  "ACCOUNTANT",
  "HR_PAYROLL",
  "AUDITOR",
]);

export function isTenantPayrollOrHrReaderRole(role?: string | null): boolean {
  if (!role || typeof role !== "string") return false;
  return TENANT_PAYROLL_HR_READER_ROLES.has(role.trim().toUpperCase());
}

/**
 * Canonical client-side mirror of Firestore Rules `isTenantAdminOrManager(bizId)`.
 * Single source of truth for gating tenant administration collections (e.g. invitations).
 */
export const TENANT_ADMIN_OR_MANAGER_ROLES: ReadonlySet<string> = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "OWNER_ADMIN",
  "ADMIN",
  "MANAGER",
]);

export function isTenantAdminOrManagerRole(role?: string | null): boolean {
  if (!role || typeof role !== "string") return false;
  return TENANT_ADMIN_OR_MANAGER_ROLES.has(role.trim().toUpperCase());
}

/**
 * Canonical client-side mirror of Firestore Rules `match /employees/{empId}` tenant-wide list
 * (`isSuperAdmin || isTenantPayrollOrHrReader || isAttendanceSupervisor`).
 */
export const TENANT_EMPLOYEE_DIRECTORY_READER_ROLES: ReadonlySet<string> = new Set([
  ...TENANT_PAYROLL_HR_READER_ROLES,
  "SUPERVISOR",
]);

export function isTenantEmployeeDirectoryReaderRole(role?: string | null): boolean {
  if (!role || typeof role !== "string") return false;
  return TENANT_EMPLOYEE_DIRECTORY_READER_ROLES.has(role.trim().toUpperCase());
}

export const DEFAULT_SYSTEM_ROLE_MODULE_MATRIX: Record<string, Record<string, boolean>> = {
  SUPER_ADMIN: {
    platform: true,
    tenants: true,
    plans: true,
    licences: true,
    security: true,
    bi: true,
    personnel: true,
    performance: true,
    organization: true,
    planning: true,
    leave: true,
    attendance: true,
    payroll: true,
    ledger: true,
    accounting: true,
    crm: true,
    leads: true,
    prospects: true,
    proformas: true,
    invoices: true,
    invoice_template: true,
    invoiceTemplate: true,
    documents: true,
    forensic: true,
    health: true,
    system_health: true,
    reliability: true,
    resilience_dlq: true,
    dlq: true,
    recovery: true,
    disaster_recovery: true,
    aicfo: true,
    employeespace: true,
    settings: true
  },
  OWNER: {
    platform: false,
    tenants: false,
    plans: false,
    licences: false,
    security: false,
    bi: true,
    personnel: true,
    performance: true,
    organization: true,
    planning: true,
    leave: true,
    attendance: true,
    payroll: true,
    ledger: true,
    accounting: true,
    crm: true,
    leads: true,
    prospects: true,
    proformas: true,
    invoices: true,
    invoice_template: true,
    invoiceTemplate: true,
    documents: true,
    forensic: false,
    health: false,
    system_health: false,
    reliability: false,
    resilience_dlq: false,
    dlq: false,
    recovery: false,
    disaster_recovery: false,
    aicfo: true,
    employeespace: true,
    settings: true
  },
  ADMIN: {
    platform: false,
    tenants: false,
    plans: false,
    licences: false,
    security: false,
    bi: true,
    personnel: true,
    performance: true,
    organization: true,
    planning: true,
    leave: true,
    attendance: true,
    payroll: true,
    ledger: true,
    accounting: true,
    crm: true,
    leads: true,
    prospects: true,
    proformas: true,
    invoices: true,
    invoice_template: true,
    invoiceTemplate: true,
    documents: true,
    forensic: false,
    health: false,
    system_health: false,
    reliability: false,
    resilience_dlq: false,
    dlq: false,
    recovery: false,
    disaster_recovery: false,
    aicfo: true,
    employeespace: true,
    settings: true
  },
  MANAGER: {
    bi: true,
    personnel: true,
    performance: true,
    organization: true,
    planning: true,
    leave: true,
    attendance: true,
    payroll: true,
    ledger: true,
    accounting: true,
    crm: true,
    leads: true,
    prospects: true,
    proformas: true,
    invoices: true,
    invoice_template: false,
    invoiceTemplate: false,
    documents: true,
    forensic: false,
    health: false,
    system_health: false,
    reliability: false,
    resilience_dlq: false,
    dlq: false,
    recovery: false,
    disaster_recovery: false,
    aicfo: true,
    employeespace: true,
    settings: false
  },
  SUPERVISOR: {
    bi: false,
    personnel: false,
    performance: false,
    organization: false,
    planning: true,
    leave: true,
    attendance: true,
    payroll: false,
    ledger: false,
    accounting: false,
    crm: false,
    leads: false,
    prospects: false,
    proformas: false,
    invoices: false,
    invoice_template: false,
    invoiceTemplate: false,
    documents: false,
    forensic: false,
    health: false,
    system_health: false,
    reliability: false,
    resilience_dlq: false,
    dlq: false,
    recovery: false,
    disaster_recovery: false,
    aicfo: false,
    employeespace: true,
    settings: false
  },
  EMPLOYEE: {
    bi: false,
    personnel: false,
    performance: false,
    organization: false,
    planning: true,
    leave: false,
    attendance: false,
    payroll: false,
    ledger: false,
    accounting: false,
    crm: false,
    leads: false,
    prospects: false,
    proformas: false,
    invoices: false,
    invoice_template: false,
    invoiceTemplate: false,
    documents: false,
    forensic: false,
    health: false,
    system_health: false,
    reliability: false,
    resilience_dlq: false,
    dlq: false,
    recovery: false,
    disaster_recovery: false,
    aicfo: false,
    employeespace: true,
    settings: false
  },
  HEAD_TELLER: {
    cash_management: true, cash: true, operations: true,
    attendance: true, planning: true, leave: true, documents: true, employeespace: true
  },
  MASTER_HEAD_TELLER: {
    platform: false,
    tenants: false,
    plans: false,
    licences: false,
    security: false,
    bi: false,
    personnel: false,
    performance: false,
    organization: false,
    planning: true,
    leave: true,
    attendance: true,
    payroll: false,
    ledger: false,
    accounting: false,
    crm: false,
    leads: false,
    prospects: false,
    proformas: false,
    invoices: false,
    invoice_template: false,
    invoiceTemplate: false,
    documents: true,
    forensic: false,
    health: false,
    system_health: false,
    reliability: false,
    resilience_dlq: false,
    dlq: false,
    recovery: false,
    disaster_recovery: false,
    aicfo: false,
    employeespace: true,
    settings: false,
    cash_management: true,
    cash: true,
    operations: true
  },
  SENIOR_TELLER: {
    cash_management: true, cash: true, operations: true,
    attendance: true, planning: true, documents: true, employeespace: true
  },
  JUNIOR_TELLER: {
    cash_management: true, cash: true, operations: true,
    attendance: true, planning: true, documents: true, employeespace: true
  },
  TELLER: {
    cash_management: true, cash: true, operations: true,
    attendance: true, planning: true, documents: true, employeespace: true
  },
  ACCOUNTANT: {
    platform: false,
    tenants: false,
    plans: false,
    licences: false,
    security: false,
    bi: true,
    personnel: false,
    performance: true,
    organization: false,
    planning: false,
    leave: false,
    attendance: false,
    payroll: true,
    ledger: true,
    accounting: true,
    crm: true,
    leads: false,
    prospects: false,
    proformas: false,
    invoices: true,
    invoice_template: false,
    invoiceTemplate: false,
    documents: true,
    forensic: false,
    health: false,
    system_health: false,
    reliability: false,
    resilience_dlq: false,
    dlq: false,
    recovery: false,
    disaster_recovery: false,
    aicfo: true,
    employeespace: true,
    settings: false,
    cash_management: false,
    cash: false,
    operations: false
  },
  AUDITOR: {
    accounting: true, ledger: true, bi: true, performance: true, aicfo: true,
    cash_management: true, cash: true, operations: true, documents: true, employeespace: true
  }
};

class PermissionServiceClass {
  private permissions: string[] = [];
  private features: Partial<FeatureMatrix> = {};
  private activeRole: string | null = null;
  private businessId: string | null = null;
  
  // Subscription parameters
  private subscriptionPlan: "TRIAL" | "STARTER" | "PROFESSIONAL" | "BUSINESS" | "ENTERPRISE" | "FREE_TIER" | string = "STARTER";
  private subscriptionStatus: "ACTIVE" | "EXPIRED" | "TRIAL" | "GRACE_PERIOD" | "BLOCKED" | "NONE" | "PENDING" | string = "ACTIVE";
  private effectiveEntitlements: EffectiveTenantEntitlements | null = null;

  // Dynamic admin-configured role-to-module authorization matrix
  private roleModuleMatrix: Record<string, Record<string, boolean>> = DEFAULT_SYSTEM_ROLE_MODULE_MATRIX;

  // Cache for capabilities checks to maximize performance and avoid redundant processing
  private capabilityCache: Record<string, boolean> = {};

  // Reactive subscribers notified whenever permission context is hydrated or reset
  private listeners: Set<() => void> = new Set();

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors from permission bootstrap
      }
    }
  }

  /**
   * Initializes the PermissionService with resolved credentials, subscriptions, and features
   */
  public init(
    role: string,
    permissions: string[],
    features: FeatureMatrix,
    subscriptionPlan?: "TRIAL" | "STARTER" | "PROFESSIONAL" | "BUSINESS" | "ENTERPRISE" | "FREE_TIER" | string,
    subscriptionStatus?: "ACTIVE" | "EXPIRED" | "TRIAL" | "GRACE_PERIOD" | "BLOCKED" | "NONE" | "PENDING" | string,
    businessId?: string | null,
    roleModuleMatrix?: Record<string, Record<string, boolean>>,
    effectiveEntitlements?: EffectiveTenantEntitlements | null
  ) {
    this.activeRole = (role && typeof role === "string" && role.trim()) ? role.trim().toUpperCase() : "UNASSIGNED";
    this.permissions = (permissions || []).map(p => p.toLowerCase());
    this.features = features || {};
    this.subscriptionPlan = (subscriptionPlan || effectiveEntitlements?.planId || "STARTER").toUpperCase();
    this.subscriptionStatus = (subscriptionStatus || effectiveEntitlements?.status || "ACTIVE").toUpperCase();
    this.businessId = businessId || null;
    if (effectiveEntitlements !== undefined) {
      this.effectiveEntitlements = effectiveEntitlements;
    } else {
      // Clear stale effectiveEntitlements if caller explicitly re-inits without them for a different tenant/plan
      if (
        this.effectiveEntitlements &&
        (this.effectiveEntitlements.businessId !== this.businessId ||
          normalizeCanonicalPlanId(this.effectiveEntitlements.planId) !== normalizeCanonicalPlanId(this.subscriptionPlan))
      ) {
        this.effectiveEntitlements = null;
      }
    }
    this.roleModuleMatrix = roleModuleMatrix && Object.keys(roleModuleMatrix).length > 0 
      ? roleModuleMatrix 
      : DEFAULT_SYSTEM_ROLE_MODULE_MATRIX;
    this.capabilityCache = {}; // Invalidate cache on re-initialization

    // Log the successful bootstrapping event to the monitoring/auditing layer
    try {
      if (this.businessId && auth.currentUser) {
        finopsEventOrchestrator.emit("AUTHORIZATION", this.businessId, {
          action: "PERMISSION_BOOTSTRAP_COMPLETE",
          role: this.activeRole,
          permissionsCount: this.permissions.length,
          plan: this.subscriptionPlan,
          status: this.subscriptionStatus
        });
      }
    } catch (e) {
      console.warn("[PermissionService] Event emission deferred:", e);
    }

    this.notifyListeners();
  }

  /**
   * Hydrates authoritative live EffectiveTenantEntitlements directly from SaaSEntitlementEngine / Server API
   * and triggers reactive UI refresh across Sidebar, DashboardShell, and RouteGuards.
   */
  public setEffectiveEntitlements(entitlements: EffectiveTenantEntitlements | null): void {
    this.effectiveEntitlements = entitlements;
    if (entitlements) {
      if (entitlements.planId) this.subscriptionPlan = entitlements.planId.toUpperCase();
      if (entitlements.status) this.subscriptionStatus = entitlements.status.toUpperCase();
      // Mirror canonical module flags into this.features for backward compatibility
      const nextFeatures: Record<string, boolean> = { ...(this.features as any) };
      for (const [k, v] of Object.entries(entitlements.modules)) {
        nextFeatures[k] = v;
        nextFeatures[k.toLowerCase()] = v;
      }
      nextFeatures.ledger = Boolean(entitlements.modules.accounting);
      nextFeatures.cash_management = Boolean(entitlements.modules.cashManagement);
      nextFeatures.cash = Boolean(entitlements.modules.cashManagement);
      nextFeatures.aicfo = Boolean(entitlements.modules.aiCfo);
      nextFeatures.ai_cfo = Boolean(entitlements.modules.aiCfo);
      nextFeatures.multi_branch = Boolean(entitlements.modules.multiBranch);
      nextFeatures.commission_engine = Boolean(entitlements.modules.commissionEngine);
      nextFeatures.audit_vault = Boolean(entitlements.modules.auditVault);
      nextFeatures.custom_sla = Boolean(entitlements.modules.customSla);
      nextFeatures.disaster_recovery = Boolean(entitlements.modules.disasterRecovery);
      this.features = nextFeatures as any;
    }
    this.capabilityCache = {};
    this.notifyListeners();
  }

  public getEffectiveEntitlements(): EffectiveTenantEntitlements | null {
    return this.effectiveEntitlements;
  }

  /**
   * Resolves explicit boolean flag in this.features for a module or its canonical aliases.
   * Returns boolean when explicitly configured, or undefined when not specified.
   */
  private lookupExplicitFeatureFlag(moduleName: string): boolean | undefined {
    if (!this.features || Object.keys(this.features).length === 0) return undefined;
    const rawMap = this.features as Record<string, unknown>;
    const lower = moduleName.toLowerCase();
    const canonical = normalizeSaasModuleId(moduleName);

    const candidates: string[] = [moduleName, lower];
    if (canonical) {
      candidates.push(canonical, canonical.toLowerCase());
      if (canonical === "aiCfo") candidates.push("aiCfo", "aicfo", "ai_cfo");
      if (canonical === "accounting") candidates.push("accounting", "ledger");
      if (canonical === "cashManagement") candidates.push("cashManagement", "cash_management", "cash", "tills", "safes");
      if (canonical === "multiBranch") candidates.push("multiBranch", "multi_branch", "multibranch");
      if (canonical === "commissionEngine") candidates.push("commissionEngine", "commission_engine", "crm", "pos");
      if (canonical === "auditVault") candidates.push("auditVault", "audit_vault", "forensic_hash_verifier");
      if (canonical === "customSla") candidates.push("customSla", "custom_sla", "dedicatedSupport");
      if (canonical === "disasterRecovery") candidates.push("disasterRecovery", "disaster_recovery");
    }

    for (const key of candidates) {
      if (typeof rawMap[key] === "boolean") {
        return rawMap[key] as boolean;
      }
    }
    return undefined;
  }

  private isModuleAllowedBySubscription(moduleName: string): boolean {
    const modLower = moduleName.toLowerCase();
    const canonicalMod = normalizeSaasModuleId(moduleName);

    // 1. Authoritative EffectiveTenantEntitlements (Gate 22 SSOT) takes 100% precedence
    if (this.effectiveEntitlements && canonicalMod) {
      return checkModuleEntitlement(this.effectiveEntitlements, canonicalMod).allowed;
    }

    // 2. Fail-closed on inactive/expired/suspended/blocked subscription states
    //    Keep "settings" accessible to OWNER so the company owner can renew/manage the tenant subscription.
    const upperStatus = String(this.subscriptionStatus || "").toUpperCase();
    if (
      upperStatus === "EXPIRED" ||
      upperStatus === "SUSPENDED" ||
      upperStatus === "INACTIVE" ||
      upperStatus === "BLOCKED"
    ) {
      if (modLower === "settings" && (this.activeRole === "OWNER" || this.activeRole === "OWNER_ADMIN")) {
        return true;
      }
      return false;
    }

    // 3. Respect explicit feature matrix flags (both true and false!) so SUPER_ADMIN plan edits & overrides apply dynamically
    const explicitFlag = this.lookupExplicitFeatureFlag(moduleName);
    if (explicitFlag !== undefined) {
      return explicitFlag;
    }

    // 4. Fallback to canonical DEFAULT_SUBSCRIPTION_PLANS ONLY when neither effectiveEntitlements nor explicit feature flag exists
    const normPlan = normalizeCanonicalPlanId(this.subscriptionPlan);
    const defaultPlan = DEFAULT_SUBSCRIPTION_PLANS.find(
      (p) => normalizeCanonicalPlanId(p.id) === normPlan
    );
    if (defaultPlan && canonicalMod) {
      return defaultPlan.featuresEnabled.some((f) => normalizeSaasModuleId(f) === canonicalMod);
    }

    // Legacy fallback for unmapped operational tabs (e.g. cash, documents, settings, employeeSpace)
    if (this.subscriptionPlan === "STARTER" && ["aicfo", "bi", "accounting", "ledger"].includes(modLower)) {
      return false;
    }

    return true;
  }

  /**
   * Verifies if the user is authorized to perform a specific system action.
   * Maps fine-grained capability queries (e.g. "payroll.approve") to role permissions.
   */
  public can(action: string): boolean {
    if (!action || typeof action !== "string") return false;
    const actionLower = action.toLowerCase();
    
    // Forensic log modification is strictly prohibited for ALL roles (including SuperAdmin)
    if (actionLower === "modify_forensic_log" || actionLower === "delete_forensic_log") {
      this.capabilityCache[actionLower] = false;
      return false;
    }

    // Platform capabilities are strictly reserved for SUPER_ADMIN role ONLY
    if (PLATFORM_CAPABILITIES.has(actionLower)) {
      const isSuper = this.activeRole === "SUPER_ADMIN";
      this.capabilityCache[actionLower] = isSuper;
      return isSuper;
    }

    // Check local cache first
    if (this.capabilityCache[actionLower] !== undefined) {
      return this.capabilityCache[actionLower];
    }

    // Fail closed if role is missing/UNASSIGNED or tenant binding is missing for non-SUPER_ADMIN
    if (!this.activeRole || this.activeRole === "UNASSIGNED") {
      this.capabilityCache[actionLower] = false;
      return false;
    }

    // Platform Super Admin possesses universal platform bypass across all features/business operations
    if (this.activeRole === "SUPER_ADMIN") {
      this.capabilityCache[actionLower] = true;
      return true;
    }

    // Reject unrecognized/malicious roles fail-closed (even if injected permission strings exist)
    const VALID_NON_SUPER_ROLES = new Set([
      "OWNER", "OWNER_ADMIN", "ADMIN", "DIRECTOR", "MANAGER", "SUPERVISOR", "HR_MANAGER", "HR_PAYROLL",
      "ACCOUNTANT", "PAYROLL_MANAGER", "TEAM_LEADER", "CFO", "CONTROLLER",
      "MASTER_HEAD_TELLER", "HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER",
      "AUDITOR", "EMPLOYEE", "GUEST"
    ]);
    if (!VALID_NON_SUPER_ROLES.has(this.activeRole)) {
      this.capabilityCache[actionLower] = false;
      return false;
    }

    // Non-SUPER_ADMIN requires valid active tenant binding
    if (!this.businessId || !String(this.businessId).trim()) {
      this.capabilityCache[actionLower] = false;
      return false;
    }

    // STRICT INVARIANT ADV-17B-01: Deny-by-default for all non-SUPER_ADMIN on ANY unknown capability
    if (!TENANT_ERP_CAPABILITIES.has(actionLower)) {
      this.capabilityCache[actionLower] = false;
      return false;
    }

    // Read-only state checks for expired/suspended subscriptions
    if (this.subscriptionStatus === "EXPIRED" || this.subscriptionStatus === "BLOCKED") {
      // Allow only non-mutating view actions
      const isReadAction =
        actionLower.startsWith("view") ||
        actionLower.startsWith("read") ||
        actionLower.endsWith(".view") ||
        actionLower.endsWith(".read") ||
        actionLower.includes("get") ||
        actionLower.includes("list");
      if (!isReadAction) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
    }

    // STRICT INVARIANT ADV-17B-02: Enforce module subscription barriers before permitting actions
    if (actionLower === "bi.read" || actionLower === "read_bi") {
      if (!this.hasModule("bi")) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
    }
    if (actionLower === "aicfo.use" || actionLower === "use_aicfo") {
      if (!this.hasModule("aicfo")) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
    }
    if (
      actionLower === "accounting.view" ||
      actionLower === "accounting.read" ||
      actionLower === "view_accounting" ||
      actionLower === "chart_of_accounts.view" ||
      actionLower === "accounting.coa.view"
    ) {
      if (
        !this.hasModule("accounting") ||
        (!this.hasRoleModuleAccess(this.activeRole || undefined, "accounting") &&
          !this.hasRoleModuleAccess(this.activeRole || undefined, "ledger"))
      ) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
    }
    if (
      actionLower === "ledger.view" ||
      actionLower === "ledger.read" ||
      actionLower === "ledger.write" ||
      actionLower === "journal.create_draft" ||
      actionLower === "journal.edit_draft" ||
      actionLower === "journal.post" ||
      actionLower === "journal.reverse" ||
      actionLower === "ledger.reverse" ||
      actionLower === "reverse_ledger" ||
      actionLower === "journal.delete" ||
      actionLower === "ledger.delete" ||
      actionLower === "accounting.period.close" ||
      actionLower === "period.close" ||
      actionLower === "view_ledger" ||
      actionLower === "write_ledger"
    ) {
      if (
        !this.hasModule("ledger") ||
        !this.hasModule("accounting") ||
        (!this.hasRoleModuleAccess(this.activeRole || undefined, "ledger") &&
          !this.hasRoleModuleAccess(this.activeRole || undefined, "accounting"))
      ) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
    }

    // EXPLICIT ROLE DENIALS — evaluated strictly BEFORE this.permissions.includes() and switch fallbacks
    // 1. ALL teller roles: strict cash-operational isolation (No transfer approval/rejection, no GL/Accounting, no Payroll, no HR Admin, no Settings, no BI/AICFO/Audit)
    const TELLER_ROLE_SET = new Set([
      "JUNIOR_TELLER",
      "SENIOR_TELLER",
      "HEAD_TELLER",
      "MASTER_HEAD_TELLER",
      "TELLER"
    ]);
    if (TELLER_ROLE_SET.has(this.activeRole)) {
      const TELLER_DENIED_CAPABILITIES = new Set([
        "transfer.approve",
        "transfer.reject",
        "write_ledger",
        "ledger.write",
        "journal.create_draft",
        "journal.edit_draft",
        "journal.post",
        "journal.reverse",
        "ledger.reverse",
        "reverse_ledger",
        "journal.delete",
        "ledger.delete",
        "accounting.period.close",
        "period.close",
        "view_ledger",
        "ledger.view",
        "ledger.read",
        "view_accounting",
        "accounting.view",
        "accounting.read",
        "chart_of_accounts.view",
        "accounting.coa.view",
        "reports.export",
        "view_payroll",
        "manage_payroll",
        "lock_payroll",
        "validate_payroll",
        "payroll.view",
        "payroll.view_own",
        "payroll.read",
        "payroll.calculate",
        "payroll.approve",
        "payroll.lock",
        "manage_employees",
        "invite_employees",
        "delete_employees",
        "employees.suspend",
        "employee.suspend",
        "employees.reactivate",
        "employee.reactivate",
        "employee.create",
        "employee.update",
        "employee.import",
        "employee.delete",
        "manage_branches",
        "create_branch",
        "branch.create",
        "branch.update",
        "manage_departments",
        "create_department",
        "department.create",
        "department.update",
        "manage_tenant_profile",
        "manage_settings",
        "business.settings",
        "settings.write",
        "manage_tenant_settings",
        "manage_tenant_users",
        "view_tenant_financials",
        "read_bi",
        "bi.read",
        "use_aicfo",
        "aicfo.use",
        "observability.view",
        "observability.read",
        "view_audit_logs",
        "security.view",
        "audit.read",
        "export_reports",
        "manage_crm",
        "crm.write",
        "leads.write",
        "prospects.write",
        "proformas.write",
        "manage_invoices",
        "invoices.write",
        "invoice_template.write",
        "documents.write",
        "documents.delete",
        "override_attendance",
        "attendance.override",
        "attendance.approve",
        "attendance.manage",
        "manage_attendance"
      ]);
      if (TELLER_DENIED_CAPABILITIES.has(actionLower)) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
      if ((this.activeRole === "JUNIOR_TELLER" || this.activeRole === "TELLER") &&
          (actionLower === "cash.transfer" || actionLower === "cash.supervise")) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
      if (this.activeRole === "SENIOR_TELLER" && actionLower === "cash.supervise") {
        this.capabilityCache[actionLower] = false;
        return false;
      }
    }

    // 2. AUDITOR: strictly read-only across ALL ERP domains (zero mutations)
    if (this.activeRole === "AUDITOR") {
      const AUDITOR_MUTATION_CAPS = new Set([
        "cash.operate", "cash.transfer", "cash.supervise", "transfer.approve", "transfer.reject",
        "write_ledger", "ledger.write", "journal.create_draft", "journal.edit_draft", "journal.post",
        "journal.reverse", "ledger.reverse", "reverse_ledger", "journal.delete", "ledger.delete",
        "accounting.period.close", "period.close",
        "manage_employees", "invite_employees", "delete_employees", "employees.suspend", "employee.suspend",
        "employees.reactivate", "employee.reactivate", "employee.create", "employee.update", "employee.import", "employee.delete",
        "manage_branches", "create_branch", "branch.create", "branch.update",
        "manage_departments", "create_department", "department.create", "department.update",
        "manage_tenant_profile", "manage_settings", "business.settings", "settings.write",
        "manage_tenant_settings", "manage_tenant_users",
        "manage_payroll", "lock_payroll", "validate_payroll", "payroll.calculate", "payroll.approve", "payroll.lock",
        "manage_attendance", "log_attendance", "override_attendance", "attendance.log", "attendance.record_self", "attendance.record_others", "attendance.manage", "attendance.delegate_others", "attendance.override", "attendance.approve",
        "request_leaves", "manage_leaves", "leave.request", "leave.create", "leaves.request", "leave.manage", "leaves.manage",
        "manage_planning", "planning.write", "planning.manage",
        "manage_crm", "crm.write", "leads.write", "prospects.write", "proformas.write",
        "manage_invoices", "invoices.write", "invoice_template.write",
        "manage_documents", "documents.write", "documents.delete"
      ]);
      if (AUDITOR_MUTATION_CAPS.has(actionLower)) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
    }

    // 3. ACCOUNTANT: accounting/payroll checker only — NO physical cash ops, NO HR admin, NO tenant settings
    if (this.activeRole === "ACCOUNTANT") {
      const ACCOUNTANT_DENIED_CAPS = new Set([
        "cash.operate", "cash.transfer", "cash.supervise", "transfer.approve", "transfer.reject",
        "manage_employees", "invite_employees", "delete_employees", "employees.suspend", "employee.suspend",
        "employees.reactivate", "employee.reactivate", "employee.create", "employee.update", "employee.import", "employee.delete",
        "manage_branches", "create_branch", "branch.create", "branch.update",
        "manage_departments", "create_department", "department.create", "department.update",
        "manage_tenant_profile", "manage_settings", "business.settings", "settings.write",
        "manage_tenant_settings", "manage_tenant_users", "payroll.calculate"
      ]);
      if (ACCOUNTANT_DENIED_CAPS.has(actionLower)) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
    }

    // 4. Non-cash operational & oversight roles: strictly denied physical cash operations & transfer approvals
    if (["EMPLOYEE", "GUEST", "SUPERVISOR", "TEAM_LEADER", "HR_MANAGER", "PAYROLL_MANAGER", "DIRECTOR", "CFO", "CONTROLLER"].includes(this.activeRole)) {
      if (["cash.operate", "cash.transfer", "cash.supervise", "transfer.approve", "transfer.reject"].includes(actionLower)) {
        this.capabilityCache[actionLower] = false;
        return false;
      }
    }

    // 5. Attendance overrides & adjustment approvals are restricted strictly to SUPER_ADMIN, OWNER, OWNER_ADMIN, ADMIN, MANAGER
    if (
      ["override_attendance", "attendance.override", "attendance.approve"].includes(actionLower) &&
      !["SUPER_ADMIN", "OWNER", "OWNER_ADMIN", "ADMIN", "MANAGER"].includes(this.activeRole || "")
    ) {
      this.capabilityCache[actionLower] = false;
      return false;
    }

    // Ledger deletion is immutable across all tenant roles (enforced in Firestore rules & accounting policy)
    if (actionLower === "journal.delete" || actionLower === "ledger.delete") {
      this.capabilityCache[actionLower] = false;
      return false;
    }

    // Restricted accounting operations MUST NEVER be granted automatically by module access or blanket OWNER shortcut
    const RESTRICTED_ACCOUNTING_OPS = new Set([
      "journal.create_draft",
      "journal.edit_draft",
      "journal.post",
      "ledger.write",
      "write_ledger",
      "journal.reverse",
      "ledger.reverse",
      "reverse_ledger",
      "accounting.period.close",
      "period.close"
    ]);

    // Business OWNER possesses authorized access to legitimate tenant ERP capabilities
    // provided module, subscription, and explicit denial checks passed above,
    // EXCEPT restricted accounting mutations which require explicit capability grants.
    if (this.activeRole === "OWNER" && !RESTRICTED_ACCOUNTING_OPS.has(actionLower)) {
      this.capabilityCache[actionLower] = true;
      return true;
    }

    let result = false;

    // Standard static actions / exact matching (only reached if NOT explicitly denied above)
    if (this.permissions.includes(actionLower)) {
      result = true;
    } else {
      // Map fine-grained capability checks (ABAC-ready mappings)
      switch (actionLower) {
        // HR / Employee Operations
        // HR / Staff Operations
        case "staff.view":
        case "staff.read":
        case "employee.view":
        case "employee.read":
          result = this.permissions.includes("view_employees") || ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "EMPLOYEE", "HR_MANAGER"].includes(this.activeRole || "") || this.hasRoleModuleAccess(this.activeRole || undefined, "personnel");
          break;
        case "employee.create":
        case "employee.update":
        case "employee.import":
          result = this.permissions.includes("manage_employees") || this.permissions.includes("invite_employees");
          break;
        case "employees.suspend":
        case "employee.suspend":
          result = this.permissions.includes("employees.suspend") || this.permissions.includes("manage_employees") || this.activeRole === "OWNER" || this.activeRole === "MANAGER";
          break;
        case "employees.reactivate":
        case "employee.reactivate":
          result = this.permissions.includes("employees.reactivate") || this.permissions.includes("manage_employees") || this.activeRole === "OWNER" || this.activeRole === "MANAGER";
          break;
        case "employee.delete":
          result = this.permissions.includes("delete_employees") || this.activeRole === "OWNER";
          break;
        case "branch.create":
        case "branch.update":
          result = this.permissions.includes("create_branch") || this.permissions.includes("manage_settings");
          break;
        case "department.create":
        case "department.update":
          result = this.permissions.includes("create_department") || this.permissions.includes("manage_settings");
          break;

        // Payroll Operations
        case "payroll.view":
        case "payroll.read":
          result = this.permissions.includes("view_payroll") || this.permissions.includes("manage_payroll") || ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT", "PAYROLL_MANAGER"].includes(this.activeRole || "") || this.hasRoleModuleAccess(this.activeRole || undefined, "payroll");
          break;
        case "payroll.view_own":
          result =
            this.activeRole === "EMPLOYEE" ||
            this.permissions.includes("payroll.view_own") ||
            this.permissions.includes("view_payroll") ||
            this.permissions.includes("manage_payroll") ||
            ["SUPER_ADMIN", "OWNER", "OWNER_ADMIN", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT", "HR_PAYROLL", "HR_MANAGER", "PAYROLL_MANAGER", "AUDITOR"].includes(this.activeRole || "");
          break;
        case "payroll.calculate":
          result = this.permissions.includes("manage_payroll");
          break;
        case "payroll.approve":
        case "payroll.lock":
          result = this.permissions.includes("lock_payroll") || this.permissions.includes("validate_payroll") || PermissionServiceClass.isPayrollChecker(this.activeRole || "");
          break;

        // Attendance Operations
        case "attendance.view":
        case "attendance.read":
          result = this.permissions.includes("view_attendance") || ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "EMPLOYEE"].includes(this.activeRole || "") || this.hasRoleModuleAccess(this.activeRole || undefined, "attendance");
          break;
        case "attendance.log":
        case "attendance.record_self":
          result =
            this.activeRole !== "AUDITOR" &&
            (
              this.permissions.includes("log_attendance") ||
              this.permissions.includes("attendance.record_others") ||
              ["SUPER_ADMIN", "OWNER", "ADMIN", "OWNER_ADMIN", "MANAGER", "SUPERVISOR", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "EMPLOYEE"].includes(this.activeRole || "")
            );
          break;
        case "attendance.record_others":
        case "attendance.manage":
          result =
            this.permissions.includes("attendance.record_others") ||
            this.permissions.includes("attendance.delegate_others") ||
            ["SUPER_ADMIN", "OWNER", "ADMIN", "OWNER_ADMIN", "MANAGER", "SUPERVISOR", "TEAM_LEADER"].includes(this.activeRole || "");
          break;
        case "attendance.override":
        case "attendance.approve":
          result =
            ["SUPER_ADMIN", "OWNER", "ADMIN", "OWNER_ADMIN", "MANAGER"].includes(this.activeRole || "") &&
            (this.permissions.includes("override_attendance") || this.activeRole === "MANAGER");
          break;

        // Leave & Vacation Operations
        case "leave.request":
        case "leave.create":
        case "leaves.request":
        case "request_leaves":
          result = this.permissions.includes("request_leaves") || this.permissions.includes("manage_leaves") || ["OWNER", "MANAGER", "SUPERVISOR", "EMPLOYEE", "HR_MANAGER", "DIRECTOR", "SUPER_ADMIN"].includes(this.activeRole || "");
          break;
        case "leave.manage":
        case "leaves.manage":
        case "manage_leaves":
          result = this.permissions.includes("manage_leaves") || ["OWNER", "MANAGER", "SUPERVISOR", "HR_MANAGER", "DIRECTOR", "SUPER_ADMIN"].includes(this.activeRole || "");
          break;

        // Accounting / General Ledger Operations
        case "accounting.view":
        case "accounting.read":
        case "view_accounting":
        case "ledger.view":
        case "ledger.read":
        case "view_ledger":
        case "chart_of_accounts.view":
        case "accounting.coa.view":
          result =
            this.permissions.includes("view_ledger") ||
            this.permissions.includes("view_accounting") ||
            ["SUPER_ADMIN", "OWNER", "OWNER_ADMIN", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT", "CONTROLLER", "AUDITOR"].includes(this.activeRole || "") ||
            this.hasRoleModuleAccess(this.activeRole || undefined, "accounting") ||
            this.hasRoleModuleAccess(this.activeRole || undefined, "ledger");
          break;
        case "export_reports":
        case "reports.export":
          result =
            this.permissions.includes("export_reports") ||
            this.permissions.includes("reports.export") ||
            ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT", "CONTROLLER", "AUDITOR"].includes(this.activeRole || "");
          break;
        case "journal.create_draft":
        case "journal.edit_draft":
          result =
            this.permissions.includes("journal.create_draft") ||
            this.permissions.includes("journal.edit_draft") ||
            this.permissions.includes("write_ledger") ||
            this.permissions.includes("ledger.write");
          break;
        case "ledger.write":
        case "write_ledger":
        case "journal.post":
          result =
            this.permissions.includes("write_ledger") ||
            this.permissions.includes("ledger.write") ||
            this.permissions.includes("journal.post");
          break;
        case "journal.reverse":
        case "ledger.reverse":
        case "reverse_ledger":
          result =
            this.permissions.includes("journal.reverse") ||
            this.permissions.includes("ledger.reverse") ||
            this.permissions.includes("reverse_ledger");
          break;
        case "journal.delete":
        case "ledger.delete":
          result = false;
          break;
        case "accounting.period.close":
        case "period.close":
          result =
            this.permissions.includes("accounting.period.close") ||
            this.permissions.includes("period.close");
          break;

        // Observability & System
        case "observability.view":
        case "observability.read":
          result = ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "CFO"].includes(this.activeRole || "");
          break;

        // Business Setting Modifications
        case "business.settings":
        case "settings.write":
          result = this.permissions.includes("manage_settings");
          break;

        // BI & AI Assistant Capabilities
        case "bi.read":
          result = this.permissions.includes("read_bi") && this.hasModule("bi");
          break;
        case "aicfo.use":
          result = this.permissions.includes("use_aicfo") && this.hasModule("aicfo");
          break;

        // Documents Space
        case "documents.read":
          result = this.permissions.includes("view_documents") || this.permissions.includes("view_employee_space");
          break;
        case "documents.write":
        case "documents.delete":
          result = this.permissions.includes("view_documents") && (this.activeRole === "OWNER" || this.activeRole === "MANAGER" || this.activeRole === "HR_MANAGER" || this.activeRole === "PAYROLL_MANAGER");
          break;

        // Planning / Schedules Operations
        case "planning.read":
        case "planning.view":
          result = this.permissions.includes("view_planning") || ["OWNER", "MANAGER", "SUPERVISOR", "EMPLOYEE"].includes(this.activeRole || "");
          break;
        case "planning.write":
        case "planning.manage":
          result = this.permissions.includes("manage_planning") || ["OWNER", "MANAGER", "SUPERVISOR"].includes(this.activeRole || "");
          break;

        // Security Logs Audit
        case "security.view":
        case "audit.read":
          result = this.permissions.includes("view_audit_logs") || ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "AUDITOR"].includes(this.activeRole || "");
          break;

        // Cash & Till Operations
        case "cash.view":
          result = this.permissions.includes("cash.view") || ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "ACCOUNTANT", "AUDITOR"].includes(this.activeRole || "") || this.hasRoleModuleAccess(this.activeRole || undefined, "cash_management");
          break;
        case "cash.operate":
          result = (this.permissions.includes("cash.operate") || ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER"].includes(this.activeRole || "")) && this.activeRole !== "AUDITOR";
          break;
        case "cash.transfer":
          result = (this.permissions.includes("cash.transfer") || ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER"].includes(this.activeRole || "")) && this.activeRole !== "AUDITOR";
          break;
        case "cash.supervise":
          result = (this.permissions.includes("cash.supervise") || ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "HEAD_TELLER", "MASTER_HEAD_TELLER"].includes(this.activeRole || "")) && this.activeRole !== "AUDITOR";
          break;
        case "transfer.approve":
        case "transfer.reject":
          result =
            !TELLER_ROLE_SET.has(this.activeRole) &&
            this.activeRole !== "AUDITOR" &&
            (this.permissions.includes("transfer.approve") ||
              this.permissions.includes("transfer.reject") ||
              ["SUPER_ADMIN", "OWNER", "OWNER_ADMIN", "ADMIN", "MANAGER"].includes(this.activeRole || ""));
          break;

        default:
          result = false;
          break;
      }
    }

    // If check failed, emit warning log for potential forensic analysis
    if (!result && this.businessId) {
      try {
        finopsEventOrchestrator.emit("AUTHORIZATION", this.businessId, {
          action: "PERMISSION_DENIED",
          actionChecked: action,
          role: this.activeRole,
          plan: this.subscriptionPlan,
          status: this.subscriptionStatus
        });
      } catch (e) {
        // Suppress background emission failures
      }
    }

    this.capabilityCache[actionLower] = result;
    return result;
  }

  /**
   * Checks if a high-fidelity workspace module is activated for the tenant, factoring in dynamic Subscription entitlements.
   */
  public hasModule(moduleName: string): boolean {
    if (!moduleName) return false;
    const modLower = moduleName.toLowerCase();
    
    // System & Platform modules are reserved exclusively for SUPER_ADMIN
    if (SUPER_ADMIN_SYSTEM_MODULES.includes(modLower)) {
      return this.activeRole === "SUPER_ADMIN";
    }

    // Super Admin bypass for all tenant modules
    if (this.activeRole === "SUPER_ADMIN") {
      return true;
    }

    return this.isModuleAllowedBySubscription(moduleName);
  }

  /**
   * Updates the dynamic role-to-module matrix configured by the tenant Admin.
   */
  public setRoleModuleMatrix(matrix: Record<string, Record<string, boolean>>): void {
    const sanitized: Record<string, Record<string, boolean>> = {};
    for (const [role, modMap] of Object.entries(matrix || {})) {
      sanitized[role] = { ...modMap };
      if (role !== "SUPER_ADMIN") {
        for (const sysMod of SUPER_ADMIN_SYSTEM_MODULES) {
          sanitized[role][sysMod] = false;
        }
      }
    }
    this.roleModuleMatrix = sanitized;
    this.capabilityCache = {};
  }

  /**
   * Returns a copy of the active role-to-module matrix.
   */
  public getRoleModuleMatrix(): Record<string, Record<string, boolean>> {
    return { ...this.roleModuleMatrix };
  }

  /**
   * Evaluates if a given role is authorized to access a specific ERP module.
   * Considers explicit Admin customizations from roleModuleMatrix, dynamic subscription entitlements, and standard role defaults.
   */
  public hasRoleModuleAccess(roleOrCurrent?: string, moduleId?: string): boolean {
    if (!moduleId) return false;
    const modLower = moduleId.toLowerCase();
    const effectiveRole = (roleOrCurrent && typeof roleOrCurrent === "string" && roleOrCurrent.trim() ? roleOrCurrent.trim() : this.activeRole || "UNASSIGNED").toUpperCase();

    // 1. Super Admin possesses universal platform bypass
    if (effectiveRole === "SUPER_ADMIN") return true;

    // 2. System modules (Forensic Audit, System Health, Reliability & DLQ, Disaster Recovery)
    // are strictly reserved for SUPER_ADMIN. Non-SUPER_ADMIN (including OWNER) are denied access.
    if (SUPER_ADMIN_SYSTEM_MODULES.includes(modLower)) {
      return false;
    }

    // 3. Dynamic SaaS Plan & Entitlement gate applies to ALL tenant roles (including OWNER)
    if (!this.isModuleAllowedBySubscription(moduleId)) {
      return false;
    }

    // 5. Business OWNER possesses sovereign access over enabled business modules
    // (after platform-only and ADV-17B-02 subscription/feature gates above).
    // A stale roleModuleMatrix entry cannot lock out OWNER from their enabled tenant modules.
    if (effectiveRole === "OWNER" || effectiveRole === "OWNER_ADMIN") return true;

    // 6. Explicit Admin-defined Matrix rule for delegated tenant roles
    if (this.roleModuleMatrix && this.roleModuleMatrix[effectiveRole]) {
      const explicitSetting = this.roleModuleMatrix[effectiveRole][modLower];
      if (explicitSetting !== undefined) {
        return Boolean(explicitSetting);
      }
    }

    // 7. Canonical ERP Role Defaults
    const defaultAllowedRoles: Record<string, string[]> = {
      bi: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "ACCOUNTANT", "AUDITOR"],
      personnel: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "HR_MANAGER"],
      performance: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "ACCOUNTANT", "AUDITOR", "HR_MANAGER"],
      organization: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER"],
      planning: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "SUPERVISOR", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "TEAM_LEADER", "HR_MANAGER", "EMPLOYEE"],
      leave: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "SUPERVISOR", "HEAD_TELLER", "MASTER_HEAD_TELLER", "HR_MANAGER", "TEAM_LEADER", "EMPLOYEE"],
      attendance: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "SUPERVISOR", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "HR_MANAGER", "TEAM_LEADER", "EMPLOYEE"],
      payroll: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "ACCOUNTANT", "PAYROLL_MANAGER"],
      ledger: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "CONTROLLER", "DIRECTOR", "MANAGER", "ACCOUNTANT", "AUDITOR"],
      accounting: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "CONTROLLER", "DIRECTOR", "MANAGER", "ACCOUNTANT", "AUDITOR"],
      crm: ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "ACCOUNTANT"],
      leads: ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER"],
      prospects: ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER"],
      proformas: ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER"],
      invoices: ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "ACCOUNTANT"],
      invoice_template: ["SUPER_ADMIN", "OWNER", "ADMIN"],
      invoiceTemplate: ["SUPER_ADMIN", "OWNER", "ADMIN"],
      documents: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "SUPERVISOR", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "AUDITOR", "HR_MANAGER", "ACCOUNTANT", "PAYROLL_MANAGER", "TEAM_LEADER", "EMPLOYEE"],
      forensic: ["SUPER_ADMIN"],
      health: ["SUPER_ADMIN"],
      system_health: ["SUPER_ADMIN"],
      reliability: ["SUPER_ADMIN"],
      resilience_dlq: ["SUPER_ADMIN"],
      dlq: ["SUPER_ADMIN"],
      recovery: ["SUPER_ADMIN"],
      disaster_recovery: ["SUPER_ADMIN"],
      aicfo: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "ACCOUNTANT", "AUDITOR"],
      employeespace: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "SUPERVISOR", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "AUDITOR", "HR_MANAGER", "ACCOUNTANT", "PAYROLL_MANAGER", "TEAM_LEADER", "EMPLOYEE"],
      settings: ["SUPER_ADMIN", "OWNER", "ADMIN"],
      cash_management: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "SUPERVISOR", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "ACCOUNTANT", "AUDITOR"],
      cash: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "SUPERVISOR", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "ACCOUNTANT", "AUDITOR"],
      operations: ["SUPER_ADMIN", "OWNER", "ADMIN", "DIRECTOR", "MANAGER", "SUPERVISOR", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "ACCOUNTANT", "AUDITOR"]
    };

    const allowed = defaultAllowedRoles[modLower] || ["SUPER_ADMIN", "OWNER", "ADMIN"];
    return allowed.includes(effectiveRole);
  }

  public static canValidateOrSealPayroll(role: string): boolean {
    const r = (role || "").toUpperCase();
    return ["SUPER_ADMIN", "OWNER", "ADMIN", "ACCOUNTANT", "OWNER_ADMIN"].includes(r);
  }

  public canValidateOrSealPayroll(role: string): boolean {
    return PermissionServiceClass.canValidateOrSealPayroll(role);
  }

  public static isPayrollChecker(role: string): boolean {
    const r = (role || "").toUpperCase();
    return ["SUPER_ADMIN", "OWNER", "ADMIN", "ACCOUNTANT"].includes(r);
  }

  public isPayrollChecker(role: string): boolean {
    return PermissionServiceClass.isPayrollChecker(role);
  }

  /**
   * Verifies if the user profile carries specific permission clearance (compatible with older stubs)
   */
  public hasPermission(permission: string): boolean {
    return this.can(permission);
  }

  /**
   * Evaluates dynamic feature states from effective entitlements.
   */
  public getFeatureState(moduleName: string): FeatureFlagState {
    if (this.activeRole === "SUPER_ADMIN") return "ENABLED";
    if (!this.hasModule(moduleName)) {
      const upperStatus = String(this.subscriptionStatus || "").toUpperCase();
      if (upperStatus === "EXPIRED" || upperStatus === "SUSPENDED" || upperStatus === "INACTIVE" || upperStatus === "BLOCKED") {
        return "DISABLED";
      }
      return "ENTERPRISE_ONLY";
    }
    return "ENABLED";
  }

  /**
   * Validates platform resource limits dynamically against EffectiveTenantEntitlements quotas.
   * Falls back to canonical plan defaults only when effectiveEntitlements has not yet been hydrated.
   */
  public checkLimit(limitKey: "employees" | "branches" | "users" | "storage" | "transactions" | "payroll_cycles", currentCount: number): LicenseCheckResult {
    if (this.activeRole === "SUPER_ADMIN") {
      return { exceeded: false, limit: Infinity, usage: currentCount };
    }

    // 1. Authoritative dynamic quotas from EffectiveTenantEntitlements
    if (this.effectiveEntitlements) {
      const quotaMap: Partial<Record<typeof limitKey, QuotaKey>> = {
        employees: "maxEmployees",
        users: "maxEmployees",
        branches: "maxBranches",
        storage: "storageMb",
        transactions: "maxMonthlyTransactions",
      };
      const mappedQuota = quotaMap[limitKey];
      if (mappedQuota) {
        const res = checkQuotaAllowance(this.effectiveEntitlements, mappedQuota, currentCount, 1);
        const exceeded = !res.allowed;
        if (exceeded && this.businessId) {
          try {
            finopsEventOrchestrator.emit("LICENSE", this.businessId, {
              action: "LICENSE_LIMIT_REACHED",
              limitKey,
              limit: res.limit,
              currentCount,
              plan: this.subscriptionPlan
            });
          } catch {}
        }
        return {
          exceeded,
          limit: res.limit,
          usage: currentCount,
          message: exceeded ? res.reason : undefined,
        };
      }
    }

    // 2. Fallback to DEFAULT_SUBSCRIPTION_PLANS
    const normPlan = normalizeCanonicalPlanId(this.subscriptionPlan);
    const matchedDefault = DEFAULT_SUBSCRIPTION_PLANS.find(
      (p) => normalizeCanonicalPlanId(p.id) === normPlan
    );

    let limit = Infinity;
    if (matchedDefault) {
      switch (limitKey) {
        case "employees":
        case "users":
          limit = matchedDefault.quotas?.maxEmployees ?? matchedDefault.userLimit;
          break;
        case "branches":
          limit = matchedDefault.quotas?.maxBranches ?? matchedDefault.maxBranches ?? 1;
          break;
        case "storage":
          limit = matchedDefault.quotas?.storageMb ?? matchedDefault.maxStorageMB ?? 1000;
          break;
        case "transactions":
          limit = matchedDefault.quotas?.maxMonthlyTransactions ?? matchedDefault.maxTransactions ?? 1000;
          break;
        case "payroll_cycles":
          limit = normPlan === "STARTER" ? 12 : 999;
          break;
      }
    } else {
      limit = 10;
    }

    const exceeded = currentCount >= limit;

    if (exceeded && this.businessId) {
      try {
        finopsEventOrchestrator.emit("LICENSE", this.businessId, {
          action: "LICENSE_LIMIT_REACHED",
          limitKey,
          limit,
          currentCount,
          plan: this.subscriptionPlan
        });
      } catch (e) {
        // Safe logging fallback
      }
    }

    return {
      exceeded,
      limit,
      usage: currentCount,
      message: exceeded 
        ? `L'utilisation actuelle (${currentCount}) atteint ou dépasse la limite autorisée (${limit}) pour le forfait ${this.subscriptionPlan}. Les données existantes sont préservées ; veuillez passer à la version supérieure pour ajouter de nouveaux éléments.`
        : undefined
    };
  }

  /**
   * Returns current active business ID
   */
  public getBusinessId(): string | null {
    return this.businessId;
  }

  /**
   * Returns current active role
   */
  public getRole(): string | null {
    return this.activeRole;
  }

  /**
   * Returns copy of active permissions
   */
  public getPermissions(): string[] {
    return [...this.permissions];
  }

  /**
   * Returns copy of active features
   */
  public getFeatures(): Partial<FeatureMatrix> {
    return { ...this.features };
  }

  /**
   * Returns active subscription plan
   */
  public getSubscriptionPlan() {
    return this.subscriptionPlan;
  }

  /**
   * Returns active subscription status
   */
  public getSubscriptionStatus() {
    return this.subscriptionStatus;
  }

  /**
   * Overrides the current subscription details for simulation purposes
   */
  public simulateSubscription(plan: "TRIAL" | "STARTER" | "PROFESSIONAL" | "BUSINESS" | "ENTERPRISE", status: "ACTIVE" | "EXPIRED" | "TRIAL" | "GRACE_PERIOD" | "BLOCKED" | "NONE") {
    this.subscriptionPlan = plan;
    this.subscriptionStatus = status;
    this.capabilityCache = {}; // Invalidate cache
  }

  /**
   * Overrides feature flags for simulation purposes
   */
  public simulateFeature(moduleName: string, enabled: boolean) {
    this.features[moduleName.toLowerCase() as keyof FeatureMatrix] = enabled;
    this.capabilityCache = {}; // Invalidate cache
  }

  /**
   * Invalidates the local permission capability cache.
   */
  public invalidateCache(): void {
    this.capabilityCache = {};
  }

  /**
   * Resets all internal permission, role, feature, and subscription state on session logout.
   */
  public reset(): void {
    this.permissions = [];
    this.features = {};
    this.activeRole = null;
    this.businessId = null;
    this.subscriptionPlan = "STARTER";
    this.subscriptionStatus = "ACTIVE";
    this.effectiveEntitlements = null;
    this.roleModuleMatrix = {};
    this.capabilityCache = {};
    this.notifyListeners();
  }
}

export const PermissionService = new PermissionServiceClass();
export default PermissionService;
