import React, { createContext, useContext, useEffect, useState, useMemo } from "react";
import { auth, db, handleFirestoreError, OperationType } from "../lib/firebase";
import { doc, onSnapshot, collection, query, where } from "firebase/firestore";
import { RuntimeEngine } from "../modules/runtime/RuntimeEngine";
import { SynchronizationEngine } from "../modules/runtime/SynchronizationEngine";
import { EventBus } from "../modules/runtime/EventBus";
import { useAuth } from "../hooks/useAuth";
import { useIdentity } from "../modules/identity/IdentityContext";
import { Business, Branch, Department, Role } from "../types";
import { BusinessResolver } from "../services/business/BusinessResolver";
import { FeatureResolver } from "../services/FeatureResolver";
import { PermissionService } from "../services/PermissionService";
import { SnapshotEngine } from "../services/business/snapshot/SnapshotEngine";
import { BusinessSnapshot } from "../services/business/snapshot/types";
import { AttendanceSnapshotEngine } from "../services/workforce/AttendanceSnapshotEngine";
import { AttendanceRepository } from "../repositories/AttendanceRepository";
import { WorkflowEngine } from "../modules/workflow/WorkflowEngine";
import {
  useEmployees,
  useLedgerTransactions,
  useEvents,
  usePayrollRecords,
  useAttendanceRecordsState,
  useForensicLogs,
  useLeavesState,
  useEmployeeContracts,
  useShifts,
  useOvertimeRequests,
  useAbsenceEvents,
  usePayrollInputsSnapshots,
  useSalaryStructures,
  usePayrollProfiles,
  useSalaryAdvances,
  usePayrollBonuses,
  usePayrollDeductions,
  usePayslips,
  useInvitations,
  useEmployeeBadges,
  useAttendanceRules,
  useCompensationModels,
  usePayrollPolicies,
  useRoleProfiles,
  useBranchDepartmentLinks,
  useBranches,
  useDepartments,
  useInvoices
} from "../hooks/useRepositories";
import { usePayrollCycle } from "../hooks/usePayrollCycle";
import { useLedgerTransactionsState } from "../hooks/useLedgerTransactions";
import { canMountGlobalLedgerListener } from "../hooks/useRealtimeEnterpriseSync";
import {
  isTenantAnalyticsReaderRole,
  isTenantPayrollOrHrReaderRole,
  isTenantAdminOrManagerRole,
} from "../services/PermissionService";

export interface BusinessContextScopes {
  hrPayrollBusinessId: string | undefined;
  adminManagerBusinessId: string | undefined;
  analyticsReaderBusinessId: string | undefined;
  ledgerBusinessId: string | undefined;
}

/**
 * Fail-closed allowlist scope resolver for BusinessContext tenant-wide listeners (Gate 17D.2F-R).
 * Every collection scope mirrors its authoritative Firestore Rules predicate 1:1.
 * Unknown, null, undefined, empty, EMPLOYEE, and Teller roles receive `undefined` on all
 * tenant-wide HR/admin/analytics/GL streams while keeping their legitimate self-scoped/cash flows.
 */
export function resolveBusinessContextScopes(
  role: string | null | undefined,
  activeBusinessId: string | undefined
): BusinessContextScopes {
  if (!activeBusinessId) {
    return {
      hrPayrollBusinessId: undefined,
      adminManagerBusinessId: undefined,
      analyticsReaderBusinessId: undefined,
      ledgerBusinessId: undefined,
    };
  }
  return {
    hrPayrollBusinessId: isTenantPayrollOrHrReaderRole(role) ? activeBusinessId : undefined,
    adminManagerBusinessId: isTenantAdminOrManagerRole(role) ? activeBusinessId : undefined,
    analyticsReaderBusinessId: isTenantAnalyticsReaderRole(role) ? activeBusinessId : undefined,
    ledgerBusinessId: canMountGlobalLedgerListener(role) ? activeBusinessId : undefined,
  };
}
import type { LedgerReadError } from "../repositories/LedgerRepository";
import type { AttendanceReadError } from "../domains/attendance/scopedAttendancePolicy";

// --- Enterprise Business Context State Machine ---
export type BusinessRuntimeState = 'INITIALIZING' | 'LOADING' | 'READY' | 'REFRESHING' | 'ERROR';

export interface BusinessContextState {
  // Backward Compatibility Fields
  business: Business | null;
  branches: Branch[];
  departments: Department[];
  settings: any | null;
  featureFlags: string[];
  permissions: string[];
  snapshot: BusinessSnapshot | null;
  isLoading: boolean;
  
  // Realtime Enterprise Data lists
  employees: any[];
  ledgerTransactions: any[];
  ledgerLoading: boolean;
  ledgerError: LedgerReadError | null;
  retryLedgerTransactions: () => void;
  events: any[];
  payrollCycles: any[];
  payrollRecords: any[];
  attendanceRecords: any[];
  attendanceLoading: boolean;
  attendanceError: AttendanceReadError | null;
  retryAttendance: () => void;
  scopedLeaves: any[] | null;
  allowedTeamEmployeeIds: string[] | null;
  attendanceTimezone: string | null;
  forensicLogs: any[];
  leaves: any[];
  leavesLoading: boolean;
  leavesError: Error | null;
  leavesHasMore: boolean;
  leavesTruncated: boolean;
  retryLeaves: () => void;
  employeeContracts: any[];
  shifts: any[];
  overtimeRequests: any[];
  absenceEvents: any[];
  payrollInputsSnapshots: any[];
  salaryStructures: any[];
  payrollProfiles: any[];
  salaryAdvances: any[];
  payrollBonuses: any[];
  payrollDeductions: any[];
  payslips: any[];
  invitations: any[];
  employeeBadges: any[];
  compensationModels: any[];
  payrollPolicies: any[];
  roleProfiles: any[];
  attendanceRules: any | null;
  branchDepartmentLinks: any[];
  attendanceSnapshot: any | null;
  invoices: any[];
  updateAttendanceRules: (rules: any) => Promise<void>;

  // --- New Enterprise V1.3 Core API ---
  
  // State Machine State
  state: BusinessRuntimeState;
  
  // Business Subsection
  currentBusiness: Business | null;
  businessStatus: string;
  businessMetadata: Record<string, any>;
  
  // Organization Subsection
  teams: any[];
  businessUnits: any[];
  costCenters: any[];
  
  // Identity Subsection
  roles: Role[];
  approvalChains: any[];
  permissionMatrix: Record<string, any>;
  roleModuleMatrix?: Record<string, Record<string, boolean>>;
  
  // Configuration Subsection (evolution of settings)
  businessSettings: any;
  payrollSettings: any;
  attendanceSettings: any;
  hrSettings: any;
  securitySettings: any;
  financeSettings: any;
  brandSettings: any;
  notificationSettings: any;
  aiSettings: any;
  
  // Licensing Subsection
  subscription: any;
  licensing: any;
  enabledModules: string[];
  
  // Runtime Subsection
  snapshotVersion: string;
  snapshotGeneratedAt: string;
  isReady: boolean;
  isRefreshing: boolean;
  hasError: boolean;
  
  selectedBranch: string | null;
  setSelectedBranch: (branchId: string | null) => void;
  selectedDepartment: string | null;
  setSelectedDepartment: (deptId: string | null) => void;
  selectedFiscalYear: number | null;
  setSelectedFiscalYear: (year: number | null) => void;
  selectedPeriod: string | null;
  setSelectedPeriod: (period: string | null) => void;
  selectedCurrency: string | null;
  setSelectedCurrency: (currency: string | null) => void;
  selectedLanguage: string | null;
  setSelectedLanguage: (lang: string | null) => void;
  
  // Navigation Subsection
  navigation: {
    sidebar: any[];
    topbar: any;
    quickActions: any[];
  };
  
  // References Subsection
  references: {
    countries: string[];
    currencies: string[];
    languages: string[];
    taxRates: any[];
    units: any[];
    calendars: any[];
    holidayTables: any[];
  };
  
  // Domain Event Bus (decoupled communications)
  publish: (event: string, payload: any) => void;
  subscribe: (event: string, callback: (payload: any) => void) => () => void;
}

const BusinessContext = createContext<BusinessContextState | null>(null);

export const BusinessProvider = ({ children }: { children: React.ReactNode }) => {
  const { authLoading } = useAuth();
  const { identity, loading: identityLoading } = useIdentity();
  
  // 0. Register with Runtime
  useEffect(() => {
    RuntimeEngine.registerModule({
      name: "BUSINESS_CORE",
      version: "1.3.0",
      onInitialize: async () => console.log("[BusinessCore] Initializing...")
    });
  }, []);

  // State Machine State
  const [state, setState] = useState<BusinessRuntimeState>('INITIALIZING');
  const [hasError, setHasError] = useState<boolean>(false);

  // Core resolved data
  const [business, setBusiness] = useState<Business | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [settings, setSettings] = useState<any | null>(null);
  const [featureFlags, setFeatureFlags] = useState<string[]>([]);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<BusinessSnapshot | null>(null);

  // Runtime State Properties
  const [selectedBranch, setSelectedBranch] = useState<string | null>(null);
  const [selectedDepartment, setSelectedDepartment] = useState<string | null>(null);
  const [selectedFiscalYear, setSelectedFiscalYear] = useState<number | null>(new Date().getFullYear());
  const [selectedPeriod, setSelectedPeriod] = useState<string | null>(
    `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}`
  );
  const [selectedCurrency, setSelectedCurrency] = useState<string | null>("USD");
  const [selectedLanguage, setSelectedLanguage] = useState<string | null>("fr");

  // In-memory Domain Event Bus listeners
  const [listeners] = useState<Record<string, Array<(payload: any) => void>>>(() => ({}));

  // Enterprise Observability Audit logger
  const traceEvent = (eventName: string, metadata?: any) => {
    console.log(`[Observability] ${eventName}`, {
      timestamp: new Date().toISOString(),
      state,
      ...metadata
    });
  };

  // Event Bus implementation
  const publish = (event: string, payload: any) => {
    console.log(`[DomainEventBus] Publish: "${event}"`, payload);
    traceEvent(`DomainEvent:${event}`, { payload });
    if (listeners[event]) {
      listeners[event].forEach((cb) => {
        try {
          cb(payload);
        } catch (e) {
          console.error(`[DomainEventBus] Error calling listener for "${event}":`, e);
        }
      });
    }
  };

  const subscribe = (event: string, callback: (payload: any) => void) => {
    if (!listeners[event]) {
      listeners[event] = [];
    }
    listeners[event].push(callback);
    return () => {
      listeners[event] = listeners[event].filter((cb) => cb !== callback);
    };
  };

  // Enterprise Hooks (will automatically listen to data based on business?.id)
  const canFetch = (state === 'READY' || state === 'REFRESHING') && Boolean(auth.currentUser);
  const activeBusinessId = canFetch ? business?.id : undefined;
  const {
    hrPayrollBusinessId,
    adminManagerBusinessId,
    analyticsReaderBusinessId,
    ledgerBusinessId,
  } = resolveBusinessContextScopes(identity?.role, activeBusinessId);

  const employees = useEmployees(activeBusinessId);
  const {
    data: ledgerTransactions,
    loading: ledgerLoading,
    error: ledgerError,
    retry: retryLedgerTransactions
  } = useLedgerTransactionsState(ledgerBusinessId);
  const events = useEvents(analyticsReaderBusinessId);
  const { payrollCycles = [] } = usePayrollCycle(hrPayrollBusinessId);
  const payrollRecords = usePayrollRecords(activeBusinessId);
  const {
    data: attendanceRecords,
    loading: attendanceLoading,
    error: attendanceError,
    retry: retryAttendance,
    scopedLeaves,
    allowedTeamEmployeeIds,
    timezone: attendanceTimezone,
  } = useAttendanceRecordsState(activeBusinessId);
  const forensicLogs = useForensicLogs(analyticsReaderBusinessId);
  const {
    data: leaves,
    loading: leavesLoading,
    error: leavesError,
    hasMore: leavesHasMore = false,
    truncated: leavesTruncated = false,
    retry: retryLeaves,
  } = useLeavesState(activeBusinessId);
  const employeeContracts = useEmployeeContracts(activeBusinessId);
  const shifts = useShifts(activeBusinessId);
  const overtimeRequests = useOvertimeRequests(hrPayrollBusinessId);
  const absenceEvents = useAbsenceEvents(hrPayrollBusinessId);
  const payrollInputsSnapshots = usePayrollInputsSnapshots(hrPayrollBusinessId);
  const salaryStructures = useSalaryStructures(hrPayrollBusinessId);
  const payrollProfiles = usePayrollProfiles(hrPayrollBusinessId);
  const salaryAdvances = useSalaryAdvances(hrPayrollBusinessId);
  const payrollBonuses = usePayrollBonuses(hrPayrollBusinessId);
  const payrollDeductions = usePayrollDeductions(hrPayrollBusinessId);
  const payslips = usePayslips(activeBusinessId);
  const invitations = useInvitations(adminManagerBusinessId);
  const employeeBadges = useEmployeeBadges(activeBusinessId);
  const attendanceRules = useAttendanceRules(activeBusinessId);
  const compensationModels = useCompensationModels(hrPayrollBusinessId);
  const payrollPolicies = usePayrollPolicies(hrPayrollBusinessId);
  const roleProfiles = useRoleProfiles(analyticsReaderBusinessId);
  const branchDepartmentLinks = useBranchDepartmentLinks(analyticsReaderBusinessId);
  const liveBranches = useBranches(activeBusinessId);
  const liveDepartments = useDepartments(activeBusinessId);
  const invoices = useInvoices(analyticsReaderBusinessId);

  const effectiveBranches = useMemo(() => {
    if (liveBranches && liveBranches.length > 0) return liveBranches;
    return branches;
  }, [liveBranches, branches]);

  const effectiveDepartments = useMemo(() => {
    if (liveDepartments && liveDepartments.length > 0) return liveDepartments;
    return departments;
  }, [liveDepartments, departments]);

  // Compute attendance snapshot dynamically on data list or rule changes
  const attendanceSnapshot = useMemo(() => {
    if (!business?.id) return null;
    try {
      return AttendanceSnapshotEngine.build({
        businessId: business.id,
        attendanceLogs: attendanceRecords || [],
        shifts: shifts || [],
        leaves: leaves || [],
        rules: attendanceRules
      });
    } catch (err) {
      console.error("[AttendanceSnapshotEngine] build failure:", err);
      return null;
    }
  }, [business?.id, attendanceRecords, shifts, leaves, attendanceRules]);

  const updateAttendanceRules = async (rules: any) => {
    if (!business?.id) return;
    try {
      await AttendanceRepository.saveRules(business.id, rules);
    } catch (err) {
      console.error("[AttendanceRepository] saveRules failure:", err);
    }
  };

  // Log initial context creation & seed workflow defaults for active business
  useEffect(() => {
    traceEvent("BusinessContextInitialized", { message: "Enterprise Context Layer Ready" });
  }, []);

  useEffect(() => {
    const role = identity?.role ? String(identity.role).toUpperCase() : undefined;
    const isAuthorizedRole = Boolean(role && ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER"].includes(role));
    if (activeBusinessId && auth.currentUser && isAuthorizedRole) {
      WorkflowEngine.seedForBusiness(activeBusinessId).catch((err) => {
        console.warn("[BusinessContext] Workflow seeding deferred:", err.message);
      });
    }
  }, [activeBusinessId, identity?.role]);

  // Map permissions from roles for authorization context
  useEffect(() => {
    const role = identity?.role;
    if (!role) {
      setPermissions([]);
      return;
    }
    const r = role.toUpperCase();
    if (r === "OWNER") setPermissions(["*"]);
    else if (r === "MANAGER") setPermissions(["manage_users", "view_reports", "manage_payroll", "edit_attendance"]);
    else if (r === "SUPERVISOR") setPermissions(["view_reports", "edit_attendance"]);
    else if (r === "EMPLOYEE") setPermissions(["view_own_data"]);
    else setPermissions([]);
  }, [identity?.role]);

  // Synchronize roleModuleMatrix and tenant subscription/features dynamically with PermissionService
  useEffect(() => {
    const activeRole = PermissionService.getRole();
    const activeBizId = business?.id || identity?.business?.id || null;
    if (activeRole && activeRole !== "UNASSIGNED" && activeBizId) {
      const nextPlan =
        identity?.subscription?.plan ||
        (business as any)?.subscription?.plan ||
        (business as any)?.plan ||
        settings?.subscription?.plan;
      const nextStatus =
        identity?.subscription?.status ||
        (business as any)?.subscription?.status ||
        settings?.subscription?.status;
      const nextFeatures =
        identity?.featureFlags ||
        (business as any)?.featureFlags ||
        settings?.featureFlags;

      if (nextPlan || nextFeatures) {
        PermissionService.init(
          activeRole,
          PermissionService.getPermissions(),
          (nextFeatures || PermissionService.getFeatures()) as any,
          nextPlan || PermissionService.getSubscriptionPlan(),
          nextStatus || PermissionService.getSubscriptionStatus(),
          activeBizId,
          settings?.roleModuleMatrix || PermissionService.getRoleModuleMatrix()
        );
        return;
      }
    }

    if (settings?.roleModuleMatrix) {
      PermissionService.setRoleModuleMatrix(settings.roleModuleMatrix);
    }
  }, [
    business,
    identity?.business?.id,
    identity?.subscription?.plan,
    identity?.subscription?.status,
    identity?.featureFlags,
    settings?.roleModuleMatrix,
    settings?.subscription?.plan,
    settings?.subscription?.status,
    settings?.featureFlags
  ]);

  // Gate 22: Hydrate live EffectiveTenantEntitlements from subscription_plans + subscriptions + commercialOverrides
  // and re-hydrate immediately whenever plan/subscription/override caches are invalidated.
  useEffect(() => {
    const activeBizId = business?.id || identity?.business?.id || null;
    const activeRole = String(identity?.role || PermissionService.getRole() || "").toUpperCase();
    if (!activeBizId || activeBizId === "none" || !auth.currentUser || activeRole === "SUPER_ADMIN") {
      return;
    }

    let cancelled = false;
    const hydrateLiveEntitlements = async (forceRefresh = false) => {
      try {
        const { FeatureResolver } = await import("../services/FeatureResolver");
        const entitlements = await FeatureResolver.resolveEntitlements(activeBizId, { forceRefresh });
        if (!cancelled && entitlements) {
          PermissionService.setEffectiveEntitlements(entitlements);
          setFeatureFlags(
            Object.entries(entitlements.modules)
              .filter(([, enabled]) => enabled)
              .map(([k]) => k)
          );
        }
      } catch (err) {
        console.warn("[BusinessContext] Live entitlement hydration notice:", err);
      }
    };

    hydrateLiveEntitlements(false);

    let unsubSub: (() => void) | undefined;
    let unsubFeat: (() => void) | undefined;
    import("../modules/runtime/EventBus")
      .then(({ EventBus }) => {
        if (cancelled) return;
        const handler = (evt: any) => {
          if (!evt?.businessId || evt.businessId === activeBizId) {
            hydrateLiveEntitlements(true);
          }
        };
        unsubSub = EventBus.subscribe("SubscriptionChanged", handler);
        unsubFeat = EventBus.subscribe("FEATURE_CACHE_INVALIDATED", handler);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unsubSub) unsubSub();
      if (unsubFeat) unsubFeat();
    };
  }, [business?.id, identity?.business?.id, identity?.role]);

  // Enterprise Application State Machine integration on Lifecycle
  useEffect(() => {
    if (authLoading || identityLoading || !auth.currentUser) {
      RuntimeEngine.setBusinessContext(null);
      setState('INITIALIZING');
      setBusiness(null);
      setBranches([]);
      setDepartments([]);
      setSettings(null);
      setFeatureFlags([]);
      setSnapshot(null);
      return;
    }

    // 1. Try to use the pre-resolved snapshot from Identity Orchestrator (Source of Truth)
    let initialResolveNeeded = true;
    if (identity?.businessSnapshot) {
      const bizSnap = identity.businessSnapshot;
      setBusiness(bizSnap.business);
      setBranches(bizSnap.branches);
      setDepartments(bizSnap.departments);
      setSettings(bizSnap.business.settings || {});
      setFeatureFlags(Object.keys(bizSnap.featureFlags || {}));
      setSnapshot(bizSnap as any);
      setState('READY');
      traceEvent("BusinessContextReadyFromIdentity", { businessId: bizSnap.id });
      initialResolveNeeded = false;

      BusinessResolver.resolve(bizSnap.id)
        .then((snapshotData) => {
          if (snapshotData?.settings) {
            setSettings(prev => ({ ...(prev || {}), ...snapshotData.settings }));
          }
        })
        .catch(err => console.warn("[BusinessContext] Background settings resolve notice:", err));
    }

    const business_id = identity?.business?.id;
    const isSuperAdmin = String(identity?.role || "").toUpperCase() === "SUPER_ADMIN";
    if (!business_id) {
      RuntimeEngine.setBusinessContext(null, { isSuperAdmin });
      setBusiness(null);
      setBranches([]);
      setDepartments([]);
      setSettings(null);
      setFeatureFlags([]);
      setSnapshot(null);
      setState(auth.currentUser ? 'READY' : 'INITIALIZING');
      return;
    }

    // Phase 2: Start Managed Synchronization (Mandatory for SSOT consistency)
    // CRITICAL: Ensure auth.currentUser is populated and business is active before starting sync
    const isAuthReady = !authLoading && !identityLoading && auth.currentUser;
    const isBizActive = 
      identity?.identityStatus === "ACTIVE" ||
      identity?.business?.status === "ACTIVE" || 
      identity?.business?.status === "APPROVED" || 
      identity?.onboardingStatus === "COMPLETED" ||
      isSuperAdmin;

    RuntimeEngine.setBusinessContext(
      isAuthReady && isBizActive && business_id !== "none" ? business_id : null,
      { isSuperAdmin }
    );
    
    if (business_id && business_id !== "none" && state !== "INITIALIZING" && state !== "LOADING" && isAuthReady && isBizActive) {
      SynchronizationEngine.startSync(business_id);
    }

    // Initial Enterprise Resolution Pipeline (Only if no snapshot was provided by Identity)
    if (initialResolveNeeded) {
      // Clear any previous business state immediately before resolving the new business
      setBusiness(null);
      setBranches([]);
      setDepartments([]);
      setSettings(null);
      setFeatureFlags([]);
      setSnapshot(null);

      // State transition to LOADING
      setState('LOADING');
      setHasError(false);
      traceEvent("BusinessContextLoading", { businessId: business_id });

      BusinessResolver.resolve(business_id)
        .then((snapshotData) => {
          setBusiness(snapshotData.business);
          setBranches(snapshotData.branches);
          setDepartments(snapshotData.departments);
          setSettings(snapshotData.settings);
          
          // Build Snapshot asynchronously to complete bootstrap cycle
          SnapshotEngine.build(snapshotData)
            .then((s) => {
              setSnapshot(s);
              setState('READY');
              traceEvent("BusinessContextReady", {
                businessId: business_id,
                snapshotVersion: s.snapshotVersion,
                generatedAt: s.generatedAt
              });
              // Publish Event to Domain Event Bus
              publish("BusinessContextReady", { businessId: business_id, version: s.snapshotVersion });
            })
            .catch((err) => {
              console.error("[SnapshotEngine] Background build failure:", err);
              setHasError(true);
              setState('ERROR');
              traceEvent("BusinessContextError", { reason: "SnapshotBuildFailed", error: err.message });
            });
        })
        .catch((err) => {
          console.error("[BusinessResolver] Primary load failure:", err);
          setHasError(true);
          setState('ERROR');
          traceEvent("BusinessContextError", { reason: "BusinessResolveFailed", error: err.message });
        });
    }

    // Phase 3: Runtime Context Redirection
    // Subscribe to Synchronization Events for Core Org structure only
    const unsubSync = EventBus.subscribe("*", (event) => {
      if (event.businessId !== business_id) return;

      switch (event.type) {
        case "BUSINESS_Synced":
          setState('REFRESHING');
          setBusiness(event.payload);
          if (event.payload.settings !== undefined && event.payload.settings !== null) {
            setSettings(prev => ({ ...(prev || {}), ...event.payload.settings }));
          }
          setFeatureFlags(event.payload.featureFlags || []);
          break;
        case "FEATURE_CACHE_INVALIDATED":
          // Fetch the absolute latest feature flags since cache is now completely invalidated
          FeatureResolver.resolveAll(business_id)
            .then(features => {
              // Convert mapped feature record back to keys representation
              const enabledFlags = Object.entries(features)
                .filter(([_, enabled]) => enabled)
                .map(([key]) => key);
              setFeatureFlags(enabledFlags);
            })
            .catch(err => {
              console.warn("[BusinessContext] Error updating feature flags after invalidation:", err);
            });
          break;
        case "BRANCHES_Synced":
          setBranches(event.payload);
          if (event.payload && event.payload.length > 0) {
            setSelectedBranch(prev => prev || event.payload[0]);
          }
          break;
        case "DEPARTMENTS_Synced":
          setDepartments(event.payload);
          break;
        case "SettingsChanged":
        case "SETTINGS_Synced":
          setSettings(prev => ({ ...(prev || {}), ...(event.payload?.updates || event.payload) }));
          break;
      }
    });

    return () => {
      unsubSync();
      SynchronizationEngine.stopSync();
      RuntimeEngine.setBusinessContext(null);
    };
  }, [identity?.business?.id, identity?.role, authLoading, identityLoading]);

  // Backward-compatible Loading state flag
  const isLoading = state === 'INITIALIZING' || state === 'LOADING';

  // Navigation snapshot builder based on permissions
  const role = identity?.role;
  const navigation = {
    sidebar: [
      { id: "dashboard", label: "Dashboard", icon: "LayoutDashboard", roles: ["OWNER", "MANAGER", "SUPERVISOR", "EMPLOYEE"] },
      { id: "organization", label: "Organisation", icon: "Network", roles: ["OWNER", "MANAGER"] },
      { id: "attendance", label: "Présences", icon: "Clock", roles: ["OWNER", "MANAGER", "SUPERVISOR"] },
      { id: "payroll", label: "Paie", icon: "CreditCard", roles: ["OWNER", "MANAGER"] },
      { id: "analytics", label: "Analytics", icon: "BarChart3", roles: ["OWNER", "MANAGER"] }
    ].filter(item => {
      if (role) {
        const r = role.toUpperCase();
        if (r === "SUPER_ADMIN") return true;
        return item.roles.includes(r);
      }
      return false;
    }),
    topbar: {
      showLanguageSelector: true,
      showNotificationCenter: true,
      quickSettings: true
    },
    quickActions: [
      { id: "check_in", label: "Pointer Entrée", action: "scan_qr", roles: ["EMPLOYEE", "SUPERVISOR"] },
      { id: "request_leave", label: "Demander un Congé", action: "create_leave", roles: ["EMPLOYEE", "SUPERVISOR", "MANAGER", "OWNER"] }
    ].filter(act => {
      if (!role) return false;
      const r = role.toUpperCase();
      if (r === "SUPER_ADMIN") return true;
      return act.roles.includes(r);
    })
  };

  // Reference data dictionary
  const references = {
    countries: ["Haiti", "France", "United States", "Canada"],
    currencies: ["HTG", "EUR", "USD", "CAD"],
    languages: ["fr", "ht", "en"],
    taxRates: [
      { id: "tca_ht", label: "TCA Haiti", rate: 0.10 },
      { id: "tva_fr", label: "TVA France", rate: 0.20 }
    ],
    units: ["Heure", "Jour", "Mois"],
    calendars: [],
    holidayTables: []
  };

  return (
    <BusinessContext.Provider value={{
      // --- Backward Compatibility ---
      business,
      branches: effectiveBranches,
      departments: effectiveDepartments,
      settings,
      featureFlags,
      permissions,
      snapshot,
      isLoading,
      employees,
      ledgerTransactions,
      events,
      payrollCycles,
      payrollRecords,
      attendanceRecords,
      attendanceLoading,
      attendanceError,
      retryAttendance,
      scopedLeaves,
      allowedTeamEmployeeIds,
      attendanceTimezone,
      forensicLogs,
      leaves,
      leavesLoading,
      leavesError,
      leavesHasMore,
      leavesTruncated,
      retryLeaves,
      employeeContracts,
      shifts,
      overtimeRequests,
      absenceEvents,
      payrollInputsSnapshots,
      salaryStructures,
      payrollProfiles,
      salaryAdvances,
      payrollBonuses,
      payrollDeductions,
      payslips,
      invitations,
      employeeBadges,
      compensationModels,
      payrollPolicies,
      roleProfiles,
      attendanceRules,
      branchDepartmentLinks,
      attendanceSnapshot,
      invoices,
      updateAttendanceRules,

      // --- New Enterprise V1.3 Core ---
      state,
      currentBusiness: business,
      businessStatus: business?.status || "ACTIVE",
      businessMetadata: (business as any)?.metadata || {},
      
      teams: [],
      businessUnits: [],
      costCenters: [],
      
      roles: (snapshot?.data?.roles as any) || [],
      approvalChains: [],
      permissionMatrix: settings?.permissionMatrix || settings || {},
      roleModuleMatrix: settings?.roleModuleMatrix || {},
      
      businessSettings: settings || {},
      payrollSettings: settings?.payroll || {},
      attendanceSettings: settings?.attendance || {},
      hrSettings: settings?.hr || {},
      securitySettings: settings?.security || {},
      financeSettings: settings?.finance || {},
      brandSettings: settings?.brand || {},
      notificationSettings: settings?.notifications || {},
      aiSettings: settings?.ai || {},
      
      subscription: (business as any)?.subscription || { plan: "FREE_TIER", status: "ACTIVE" },
      licensing: { tier: "Enterprise", seats: 100 },
      enabledModules: ["workforce", "attendance", "payroll", "analytics"],
      
      snapshotVersion: snapshot?.snapshotVersion || "1.0.0",
      snapshotGeneratedAt: snapshot?.generatedAt || new Date().toISOString(),
      isReady: state === 'READY' || state === 'REFRESHING',
      isRefreshing: state === 'REFRESHING',
      hasError,
      
      selectedBranch,
      setSelectedBranch,
      selectedDepartment,
      setSelectedDepartment,
      selectedFiscalYear,
      setSelectedFiscalYear,
      selectedPeriod,
      setSelectedPeriod,
      selectedCurrency,
      setSelectedCurrency,
      selectedLanguage,
      setSelectedLanguage,
      
      navigation,
      references,
      
      ledgerLoading,
      ledgerError,
      retryLedgerTransactions,
      publish,
      subscribe
    }}>
      {children}
    </BusinessContext.Provider>
  );
};

export const useBusinessContext = () => {
  const ctx = useContext(BusinessContext);
  if (!ctx) throw new Error("useBusinessContext must be inside BusinessProvider");
  return ctx;
};

export const useOptionalBusinessContext = () => {
  return useContext(BusinessContext);
};

// --- Specialized Business Selectors for Maximum Render Performance ---

export const useCurrentBusiness = () => {
  const { currentBusiness } = useBusinessContext();
  return currentBusiness;
};

export const useBusinessBranches = () => {
  const { branches } = useBusinessContext();
  return branches;
};

export const useBusinessDepartments = () => {
  const { departments } = useBusinessContext();
  return departments;
};

export const useBusinessPermissions = () => {
  const { permissions } = useBusinessContext();
  return permissions;
};

export const useBusinessSettings = () => {
  const { businessSettings } = useBusinessContext();
  return businessSettings;
};

export const useBusinessFeatureFlags = () => {
  const { featureFlags } = useBusinessContext();
  return featureFlags;
};

export const useBusinessSubscription = () => {
  const { subscription } = useBusinessContext();
  return subscription;
};

export const useBusinessRuntimeState = () => {
  const { state, isReady, isRefreshing, hasError } = useBusinessContext();
  return { state, isReady, isRefreshing, hasError };
};

export const useDomainEventBus = () => {
  const { publish, subscribe } = useBusinessContext();
  return { publish, subscribe };
};
