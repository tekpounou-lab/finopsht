import React, { useState, useMemo, useEffect, Suspense, lazy } from "react";
import { HelpCircle, Lock, Sparkles } from "lucide-react";
import { useAuth } from "../hooks/useAuth";
import { useBusinessContext } from "../contexts/BusinessContext";
import { useI18n } from "../i18n";
import { lazyWithRetry } from "../utils/lazyWithRetry";
import { 
  Sidebar, 
  TopBar, 
  QuickActionMenu, 
  UserDropdown, 
  useNavigation, 
  useQuickActions 
} from "./dashboard";
import { useNotifications } from "../hooks/useNotifications";
import { normalizeTab } from "./dashboard/hooks/useNavigation";
import { Role, Business } from "../types";
import EnterpriseErrorBoundary from "./ui/ErrorBoundary";
import { AccessDenied } from "../navigation/RouteGuards";
import { EditProfileModal } from "./profile/EditProfileModal";
import { EmployeeRepository } from "../repositories/EmployeeRepository";
import { PayrollRepository } from "../repositories/PayrollRepository";
import { ForensicLogRepository } from "../repositories/ForensicLogRepository";
import { LedgerRepository } from "../repositories/LedgerRepository";
import EmployeeProfileDialog from "./staff/EmployeeProfileDialog";
import { db } from "../lib/firebase";
import { doc, setDoc, serverTimestamp } from "firebase/firestore";
import { sanitizeAndEnrichLedgerTransaction } from "../services/AccountingEngine";
import { isBranchScopedTellerRole } from "../domains/rbac/operationalProfilePolicy";
import { PermissionService } from "../services/PermissionService";
import {
  getSaasModuleDefinition,
  getSaasModuleForTab,
} from "../constants/saasModules";

// Subcomponents - Lazy loaded for performance & code splitting
const AttendanceLedger = lazyWithRetry(() => import("../pages/AttendanceLedger"));
const PayrollEngine = lazyWithRetry(() => import("./PayrollEngine"));
const EventStreamPage = lazyWithRetry(() => import("../pages/reliability/EventStreamPage"));
const AiCfoAssistant = lazyWithRetry(() => import("./AiCfoAssistant"));
const LeaveManagement = lazyWithRetry(() => import("./LeaveManagement"));
const DocumentsManager = lazyWithRetry(() => import("./DocumentsManager"));
const BusinessAdministrationCenter = lazyWithRetry(() => import("./admin/settings/BusinessAdministrationCenter"));
const SystemHealthConsole = lazyWithRetry(() => import("../pages/SystemHealthConsole"));
const DisasterRecovery = lazyWithRetry(() => import("./DisasterRecovery"));
const EnterpriseSetupWizard = lazyWithRetry(() => import("./onboarding/EnterpriseSetupWizard"));
const MyWorkspace = lazyWithRetry(() => import("../pages/employee/MyWorkspace"));
const ConnectedOrganizationStructure = lazyWithRetry(() => import("./ConnectedOrganizationStructure"));
const ConnectedFinanceLedger = lazyWithRetry(() => import("./ConnectedFinanceLedger"));
const ConnectedForensicLogs = lazyWithRetry(() => import("./ConnectedForensicLogs"));
const ConnectedPersonnel = lazyWithRetry(() => import("./ConnectedPersonnel"));
const ConnectedSchedules = lazyWithRetry(() => import("./ConnectedSchedules"));
const PerformanceIntelligenceCenter = lazyWithRetry(() => import("../pages/PerformanceIntelligenceCenter"));
const CrmCenter = lazyWithRetry(() => import("./crm/CrmCenter"));
const ConnectedBusinessIntelligence = lazyWithRetry(() => import("./ConnectedBusinessIntelligence"));
const SuperAdminPlatform = lazyWithRetry(() => import("../pages/SuperAdminPlatform"));
const NotificationsCenter = lazyWithRetry(() => import("./NotificationsCenter"));

export interface DashboardShellProps {
  initialTab?: string;
  initialSubTab?: "LEADS" | "PROFORMAS" | "INVOICES" | "TEMPLATES" | "PENDING";
}

export function DashboardShell({ initialTab, initialSubTab }: DashboardShellProps = {}) {
  const { user: authUser, identity, dbEmployee, dbUser, role: authRole, logout } = useAuth();
  const currentRole: Role = (authRole as Role) || (identity?.role as Role) || "EMPLOYEE";

  // Resolve full display name from SSOT identity context
  const resolvedUserName = useMemo(() => {
    if (identity?.displayName && identity.displayName.trim().length > 1) {
      return identity.displayName.trim();
    }
    if (identity?.userProfile?.name && identity.userProfile.name.trim().length > 1) {
      return identity.userProfile.name.trim();
    }
    if (identity?.employee?.name && identity.employee.name.trim().length > 1) {
      return identity.employee.name.trim();
    }
    if (dbEmployee?.name && dbEmployee.name.trim().length > 1) {
      return dbEmployee.name.trim();
    }
    if (dbUser?.name && dbUser.name.trim().length > 1) {
      return dbUser.name.trim();
    }
    if (authUser?.displayName && authUser.displayName.trim().length > 1) {
      return authUser.displayName.trim();
    }
    if (authUser?.email) {
      const prefix = authUser.email.split("@")[0];
      if (prefix) {
        return prefix
          .replace(/[._-]/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase());
      }
    }
    return "Administrateur";
  }, [identity, dbEmployee, dbUser, authUser]);

  const {
    business: liveBusiness,
    branches: liveBranches = [],
    departments: liveDepartments = [],
    employees = [],
    ledgerTransactions = [],
    payrollRecords = [],
    payrollCycles = [],
    attendanceRecords = [],
    attendanceLoading = false,
    attendanceError = null,
    retryAttendance,
    scopedLeaves = null,
    allowedTeamEmployeeIds = null,
    attendanceTimezone = null,
    forensicLogs = [],
    leaves = [],
    leavesError = null,
    leavesHasMore = false,
    leavesTruncated = false,
    retryLeaves,
    events = [],
    employeeContracts = [],
    employeeBadges = [],
    salaryAdvances = [],
    payrollBonuses = [],
    payrollDeductions = [],
    attendanceRules,
    businessSettings,
    settings,
  } = useBusinessContext();

  const workspaceBusinessSettings = useMemo(
    () => ({
      ...(liveBusiness?.settings || {}),
      ...(settings || {}),
      ...(businessSettings || {}),
      ...(attendanceRules
        ? {
            attendanceRules,
            standardHoursPerDay:
              attendanceRules.standardHoursPerDay ??
              businessSettings?.standardHoursPerDay ??
              settings?.standardHoursPerDay ??
              liveBusiness?.settings?.standardHoursPerDay,
            workingDays:
              attendanceRules.workingDays ??
              businessSettings?.workingDays ??
              settings?.workingDays ??
              liveBusiness?.settings?.workingDays,
            holidays:
              attendanceRules.holidays ??
              businessSettings?.holidays ??
              settings?.holidays ??
              liveBusiness?.settings?.holidays,
          }
        : {}),
    }),
    [liveBusiness?.settings, settings, businessSettings, attendanceRules]
  );

  // Canonical resolution of tenant business ID with zero fake fallbacks
  const resolvedBusinessId = useMemo(() => {
    return (
      liveBusiness?.id ||
      identity?.business?.id ||
      (dbUser as any)?.businessId ||
      (dbUser as any)?.business_id ||
      (dbEmployee as any)?.businessId ||
      (dbEmployee as any)?.business_id ||
      ""
    );
  }, [liveBusiness, identity, dbUser, dbEmployee]);

  const actorAssignedBranchId = useMemo(() => {
    return (
      (dbEmployee as any)?.branch_id ||
      (dbEmployee as any)?.branchId ||
      (dbUser as any)?.branch_id ||
      (dbUser as any)?.branchId ||
      (identity?.employee as any)?.branch_id ||
      (identity?.employee as any)?.branchId ||
      null
    );
  }, [dbEmployee, dbUser, identity]);

  // 1. Navigation Hook with normalized tab mapping
  const { activeTab, setActiveTab, isTabAuthorized } = useNavigation(currentRole, initialTab);
  const normalizedActiveTab = normalizeTab(activeTab);

  // 2. Quick Actions / Command Palette Hook
  const {
    isCommandPaletteOpen,
    setIsCommandPaletteOpen,
    searchQuery,
    setSearchQuery,
    filteredActions,
    executeAction,
  } = useQuickActions(setActiveTab, currentRole);

  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  const [isEditProfileModalOpen, setIsEditProfileModalOpen] = useState(false);
  const [isHelpModalOpen, setIsHelpModalOpen] = useState(false);
  const [focusedEmployeeIdForProfile, setFocusedEmployeeIdForProfile] = useState<string | null>(null);
  const [entitlementTick, setEntitlementTick] = useState(0);

  useEffect(() => {
    return PermissionService.subscribe(() => {
      setEntitlementTick((t) => t + 1);
    });
  }, []);

  // Gate 24: Redirect direct navigation from a forbidden financial entry (ledger / cash / reports)
  // to the first accessible one without redirect loops. If none is accessible, stay on the locked pane.
  useEffect(() => {
    const financialTabs = ["ledger", "cash", "reports"] as const;
    if (!financialTabs.includes(normalizedActiveTab as any)) return;

    const hasPermissionInit =
      Boolean(PermissionService.getRole()) && PermissionService.getRole() !== "UNASSIGNED";
    if (!hasPermissionInit || currentRole === "SUPER_ADMIN") return;

    const isFinTabAccessible = (tab: (typeof financialTabs)[number]): boolean => {
      if (!isTabAuthorized(tab)) return false;
      const saasMod = getSaasModuleForTab(tab);
      if (saasMod && !PermissionService.hasModule(saasMod)) return false;
      if (tab === "cash" && !PermissionService.can("cash.view")) return false;
      if (
        tab === "ledger" &&
        !PermissionService.can("accounting.view") &&
        !PermissionService.can("ledger.view")
      ) {
        return false;
      }
      if (tab === "reports" && !PermissionService.can("view_reports")) return false;
      return true;
    };

    const currentTab = normalizedActiveTab as (typeof financialTabs)[number];
    if (isFinTabAccessible(currentTab)) return;

    const fallbackTab = financialTabs.find((t) => t !== currentTab && isFinTabAccessible(t));
    if (fallbackTab) {
      setActiveTab(fallbackTab);
    }
  }, [normalizedActiveTab, currentRole, isTabAuthorized, setActiveTab, entitlementTick]);

  // Real-time Notifications Hook
  const { unreadCount: realTimeUnreadCount } = useNotifications(
    liveBusiness?.id
  );

  // Pending leaves count for badge
  const pendingLeavesCount = useMemo(() => {
    return (leaves || []).filter((l: any) => l.status === "PENDING").length;
  }, [leaves]);

  return (
    <div className="flex h-screen w-full bg-slate-950 text-slate-100 overflow-hidden font-sans relative" id="finops-enterprise-app-shell">
      {/* 1. Sidebar Navigation (Desktop Persistent + Mobile Drawer) */}
      <Sidebar
        activeTab={normalizedActiveTab}
        onSelectTab={setActiveTab}
        currentRole={currentRole}
        isOpen={isMobileSidebarOpen}
        onCloseMobile={() => setIsMobileSidebarOpen(false)}
        badgeCounts={{
          leaves: pendingLeavesCount,
          notifications: realTimeUnreadCount,
        }}
      />

      {/* Main Column Container */}
      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        {/* 2. TopBar Navigation & Global Controls */}
        <TopBar
          currentBusiness={liveBusiness}
          businesses={liveBusiness ? [liveBusiness] : []}
          onSelectBusiness={() => {}}
          onOpenMobileMenu={() => setIsMobileSidebarOpen((prev) => !prev)}
          onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
          onOpenNotifications={() => setIsNotificationsOpen(true)}
          notificationCount={realTimeUnreadCount}
          currentRole={currentRole}
          userSlot={
            <UserDropdown
              currentUser={{ name: resolvedUserName, email: authUser?.email || identity?.email || "" }}
              currentRole={currentRole}
              onLogout={logout}
              onNavigateToProfile={() => setIsEditProfileModalOpen(true)}
              onNavigateToSupport={() => setIsHelpModalOpen(true)}
              onNavigateToSettings={() => setActiveTab("settings")}
            />
          }
        />

        {/* 3. Main Workspace Area */}
        <main className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8 bg-slate-950" id="finops-workspace-content">
          <EnterpriseErrorBoundary key={normalizedActiveTab} sectionName="WORKSPACE_TAB">
            <Suspense
              fallback={
                <div className="flex items-center justify-center min-h-[400px] text-xs text-slate-500 font-medium">
                  <div className="flex flex-col items-center gap-3">
                    <div className="w-6 h-6 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin" />
                    <span>Chargement du module ERP...</span>
                  </div>
                </div>
              }
            >
            {(() => {
              const hasPermissionInit = Boolean(PermissionService.getRole()) && PermissionService.getRole() !== "UNASSIGNED";
              const tabSaasModule = getSaasModuleForTab(normalizedActiveTab);
              const isSaasModuleLocked =
                hasPermissionInit &&
                currentRole !== "SUPER_ADMIN" &&
                Boolean(tabSaasModule) &&
                !PermissionService.hasModule(tabSaasModule!);

              const permissionGateDenied =
                hasPermissionInit &&
                ((normalizedActiveTab === "cash" && !PermissionService.can("cash.view")) ||
                  (normalizedActiveTab === "ledger" && !PermissionService.can("accounting.view") && !PermissionService.can("ledger.view")) ||
                  (normalizedActiveTab === "reports" && !PermissionService.can("view_reports")) ||
                  (normalizedActiveTab === "payroll" && !PermissionService.can("payroll.view") && !PermissionService.can("view_payroll")) ||
                  (normalizedActiveTab === "dashboard" && !PermissionService.can("bi.read") && !PermissionService.can("read_bi") && !PermissionService.can("view_dashboard")));

              if (normalizedActiveTab !== "onboarding" && !isTabAuthorized(normalizedActiveTab)) {
                return (
                  <AccessDenied
                    title="Module Non Autorisé"
                    message={`Votre rôle (${currentRole}) ne dispose pas des autorisations requises pour accéder à ce module.`}
                  />
                );
              }

              if (isSaasModuleLocked && tabSaasModule) {
                const modDef = getSaasModuleDefinition(tabSaasModule);
                const liveEnt = PermissionService.getEffectiveEntitlements();
                const planLabel = liveEnt?.planName || PermissionService.getSubscriptionPlan();
                const isSubscriptionOwner = currentRole === "OWNER";
                const statusInfo =
                  liveEnt && !liveEnt.isEntitled
                    ? isSubscriptionOwner
                      ? `L'abonnement de votre entreprise est actuellement au statut ${liveEnt.status}. Renouvelez ou régularisez le forfait de l'entreprise pour restaurer l'accès à ce module.`
                      : `L'abonnement de votre entreprise est actuellement au statut ${liveEnt.status}. Contactez le propriétaire (OWNER) de votre entreprise pour rétablir l'accès. Aucun abonnement individuel n'est requis.`
                    : isSubscriptionOwner
                      ? `Ce module n'est pas inclus dans le forfait actuel de votre entreprise (${planLabel}). Mettez à niveau le forfait de l'entreprise pour l'activer.`
                      : `Ce module n'est pas inclus dans le forfait actuel de votre entreprise (${planLabel}). Contactez le propriétaire (OWNER) de votre entreprise pour l'activer. Aucun abonnement individuel n'est requis.`;
                return (
                  <div className="max-w-xl mx-auto my-12 p-8 bg-slate-900/70 border border-amber-500/30 rounded-2xl text-center space-y-4">
                    <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
                      <Lock className="w-6 h-6" />
                    </div>
                    <h2 className="text-lg font-bold text-slate-100">
                      Module Verrouillé — {modDef?.label || tabSaasModule}
                    </h2>
                    <p className="text-xs text-slate-400 leading-relaxed">
                      {statusInfo}
                    </p>
                    {isSubscriptionOwner && (
                      <button
                        type="button"
                        onClick={() => setActiveTab("settings")}
                        className="inline-flex items-center gap-2 px-5 py-2.5 bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs rounded-xl transition cursor-pointer"
                      >
                        <Sparkles className="w-4 h-4" />
                        Gérer l'abonnement de l'entreprise
                      </button>
                    )}
                  </div>
                );
              }

              if (permissionGateDenied) {
                return (
                  <AccessDenied
                    title="Module Non Autorisé"
                    message={`Votre rôle (${currentRole}) ne dispose pas des autorisations requises pour accéder à ce module.`}
                  />
                );
              }
              return null;
            })()}

            {(normalizedActiveTab === "onboarding" || isTabAuthorized(normalizedActiveTab)) &&
              !(Boolean(PermissionService.getRole()) &&
                PermissionService.getRole() !== "UNASSIGNED" &&
                ((currentRole !== "SUPER_ADMIN" &&
                  Boolean(getSaasModuleForTab(normalizedActiveTab)) &&
                  !PermissionService.hasModule(getSaasModuleForTab(normalizedActiveTab)!)) ||
                  (normalizedActiveTab === "cash" && !PermissionService.can("cash.view")) ||
                  (normalizedActiveTab === "ledger" && !PermissionService.can("accounting.view") && !PermissionService.can("ledger.view")) ||
                  (normalizedActiveTab === "reports" && !PermissionService.can("view_reports")) ||
                  (normalizedActiveTab === "payroll" && !PermissionService.can("payroll.view") && !PermissionService.can("view_payroll")) ||
                  (normalizedActiveTab === "dashboard" && !PermissionService.can("bi.read") && !PermissionService.can("read_bi") && !PermissionService.can("view_dashboard")))) && (
            <>
            {(normalizedActiveTab === "platform" || normalizedActiveTab === "tenants" || normalizedActiveTab === "superadmin") && (
              currentRole === "SUPER_ADMIN" ? (
                <SuperAdminPlatform initialTab={initialSubTab === "PENDING" ? "pending" : "tenants"} />
              ) : (
                <AccessDenied requiredRole="SUPER_ADMIN" message="Ce module est strictement réservé à la supervision plateforme Super Admin." />
              )
            )}

            {normalizedActiveTab === "plans" && (
              currentRole === "SUPER_ADMIN" ? (
                <SuperAdminPlatform initialTab="plans" />
              ) : (
                <AccessDenied requiredRole="SUPER_ADMIN" message="La gestion des plans et licences globales est strictement réservée au Super Admin." />
              )
            )}

            {normalizedActiveTab === "security" && (
              currentRole === "SUPER_ADMIN" ? (
                <SuperAdminPlatform initialTab="security" />
              ) : (
                <AccessDenied requiredRole="SUPER_ADMIN" message="Le centre de sécurité plateforme est strictement réservé au Super Admin." />
              )
            )}

            {normalizedActiveTab === "dashboard" && (
              <ConnectedBusinessIntelligence
                current_business_id={resolvedBusinessId}
                employees={employees}
                ledgerTransactions={ledgerTransactions}
                payrollRecords={payrollRecords}
                attendanceRecords={attendanceRecords}
              />
            )}

            {normalizedActiveTab === "organization" && (
              <ConnectedOrganizationStructure />
            )}

            {normalizedActiveTab === "personnel" && (
              <ConnectedPersonnel
                employees={employees}
                branches={liveBranches}
                departments={liveDepartments}
                currentRole={currentRole}
                currentUser={{ name: authUser?.displayName || "Admin", email: authUser?.email || "", id: authUser?.uid || "usr_1" }}
                attendanceRecords={attendanceRecords}
                handleUpdateAttendance={() => {}}
                employeeBadges={[]}
                handleAddEvent={() => {}}
                handleAddForensicLog={() => {}}
                currentBusiness={liveBusiness}
                ledgerTransactions={ledgerTransactions}
                payrollRecords={payrollRecords}
                employeeContracts={employeeContracts || []}
                language="fr"
                setFocusedEmployeeIdForProfile={setFocusedEmployeeIdForProfile}
                setActiveTab={setActiveTab}
              />
            )}

            {normalizedActiveTab === "payroll" && (
              <>
                {!resolvedBusinessId && (
                  <div className="mb-4 p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between">
                    <span className="font-semibold">⚠️ Attention : Identifiant d'entreprise actif non résolu. La modification du cycle de paie est suspendue pour garantir l'isolation des données multi-tenant.</span>
                  </div>
                )}
                <PayrollEngine
                  currentRole={currentRole}
                  current_business_id={resolvedBusinessId}
                  employees={employees}
                  ledgerTransactions={ledgerTransactions}
                  payrollCycles={payrollCycles}
                  payrollRecords={payrollRecords}
                  attendanceRecords={attendanceRecords}
                  onLockCycle={async (cycleId, lockedBy) => {
                    if (!resolvedBusinessId) {
                      console.error("[Payroll] Lock cycle aborted: unresolved tenant business ID.");
                      return;
                    }
                    console.debug(`[Payroll] Cycle locked: ${cycleId} by ${lockedBy}`);
                    await PayrollRepository.updateCycle(cycleId, {
                      status: "LOCKED",
                      validatedBy: lockedBy,
                      validatedAt: new Date().toISOString(),
                      business_id: resolvedBusinessId
                    });
                  }}
                  onAddCycle={async (cycle) => {
                    const targetBizId = cycle.business_id || resolvedBusinessId;
                    if (!targetBizId) {
                      console.error("[Payroll] Create cycle aborted: unresolved tenant business ID.");
                      return;
                    }
                    console.debug(`[Payroll] Creating cycle with period: ${cycle.startDate}, ${cycle.endDate} -> generated name: "${cycle.cycleName}"`);
                    await PayrollRepository.createCycle({ ...cycle, business_id: targetBizId });
                    console.debug(`[Payroll] Cycle created with ID: ${cycle.id} and name: "${cycle.cycleName}"`);
                  }}
                  onUpdateCycle={async (cycleId, updates) => {
                    if (!resolvedBusinessId) {
                      console.error("[Payroll] Update cycle aborted: unresolved tenant business ID.");
                      return;
                    }
                    console.debug(`[Payroll] Updating cycle ${cycleId}:`, updates);
                    await PayrollRepository.updateCycle(cycleId, {
                      ...updates,
                      business_id: resolvedBusinessId
                    });
                  }}
                  onDeleteCycle={async (cycleId) => {
                    if (!resolvedBusinessId) {
                      console.error("[Payroll] Delete cycle aborted: unresolved tenant business ID.");
                      return;
                    }
                    console.debug(`[Payroll] Deleting cycle ${cycleId}`);
                    await PayrollRepository.deleteCycle(cycleId, resolvedBusinessId, authUser?.uid || "admin");
                  }}
                  onAddRecords={async (records) => {
                    if (!resolvedBusinessId) {
                      console.error("[Payroll] Add records aborted: unresolved tenant business ID.");
                      return;
                    }
                    console.debug(`[Payroll] Employees added: ${records.length} payroll records`);
                    for (const rec of records) {
                      const ref = doc(db, "payroll_records", rec.id);
                      await setDoc(ref, {
                        ...rec,
                        business_id: resolvedBusinessId,
                        updated_at: serverTimestamp()
                      }, { merge: true });
                    }
                  }}
                  onAddForensicLog={async (log) => {
                    if (!resolvedBusinessId) {
                      console.error("[Payroll] Forensic log aborted: unresolved tenant business ID.");
                      return;
                    }
                    console.debug(`[Payroll] Forensic log recorded: ${log.id}`);
                    await ForensicLogRepository.writeForensicLog({
                      ...log,
                      business_id: resolvedBusinessId
                    });
                  }}
                  onAddEvent={async (ev) => {
                    if (!resolvedBusinessId) {
                      console.error("[Payroll] Add event aborted: unresolved tenant business ID.");
                      return;
                    }
                    console.debug(`[Payroll] Event published: ${ev.type}`);
                    const ref = doc(db, "erp_events", ev.id);
                    await setDoc(ref, {
                      ...ev,
                      business_id: resolvedBusinessId,
                      created_at: serverTimestamp()
                    }, { merge: true });
                  }}
                  onAddTransaction={async (tx) => {
                    if (!resolvedBusinessId) {
                      console.error("[Payroll] Add transaction aborted: unresolved tenant business ID.");
                      return;
                    }
                    console.debug(`[Payroll] Ledger transaction posted via backend API: ${tx.id}`);
                    await LedgerRepository.save({
                      ...tx,
                      business_id: resolvedBusinessId,
                      businessId: resolvedBusinessId
                    });
                  }}
                />
              </>
            )}

            {(normalizedActiveTab === "ledger" || normalizedActiveTab === "reports" || normalizedActiveTab === "cash") && (
              <ConnectedFinanceLedger
                currentBranchId={
                  actorAssignedBranchId || (isBranchScopedTellerRole(currentRole) ? null : liveBranches[0]?.id || null)
                }
                initialView={
                  normalizedActiveTab === "reports"
                    ? "REPORT_CENTER"
                    : normalizedActiveTab === "cash"
                    ? "CASH_MANAGEMENT"
                    : undefined
                }
              />
            )}

            {normalizedActiveTab === "attendance" && (
              <AttendanceLedger
                currentRole={currentRole}
                currentUser={{ name: authUser?.displayName || "Administrateur", id: authUser?.uid || "usr_1" }}
                current_business_id={resolvedBusinessId}
                currentBranchId={actorAssignedBranchId || (isBranchScopedTellerRole(currentRole) ? null : liveBranches[0]?.id || null)}
                isOffline={false}
                employees={employees}
                attendanceRecords={attendanceRecords}
                attendanceLoading={attendanceLoading}
                attendanceError={attendanceError}
                onRetryAttendance={retryAttendance}
                branches={liveBranches}
                departments={liveDepartments}
                onAddEvent={() => {}}
                onAddForensicLog={() => {}}
                onUpdateAttendance={() => {}}
              />
            )}

            {normalizedActiveTab === "planning" && (
              <ConnectedSchedules
                currentRole={currentRole}
                currentUser={{ name: authUser?.displayName || "Administrateur", id: authUser?.uid || "usr_1" } as any}
                current_business_id={resolvedBusinessId}
                branches={liveBranches}
                departments={liveDepartments}
                onAddEvent={() => {}}
                onAddForensicLog={() => {}}
              />
            )}

            {normalizedActiveTab === "leaves" && (
              <LeaveManagement
                currentRole={currentRole}
                currentUser={{ name: authUser?.displayName || "User", id: authUser?.uid || "usr_1" }}
                current_business_id={resolvedBusinessId}
                employees={employees}
                leaves={leaves}
                leavesError={leavesError}
                leavesHasMore={leavesHasMore}
                leavesTruncated={leavesTruncated}
                onRetryLeaves={retryLeaves}
                onAddEvent={() => {}}
                onAddForensicLog={() => {}}
              />
            )}

            {normalizedActiveTab === "performance" && (
              <PerformanceIntelligenceCenter />
            )}

            {normalizedActiveTab === "crm" && (
              <CrmCenter
                businessId={resolvedBusinessId}
                currentRole={currentRole}
                currentUser={{
                  name: resolvedUserName || authUser?.displayName || "Administrateur",
                  id: authUser?.uid || "usr_1",
                  email: authUser?.email || ""
                }}
                currentBusiness={liveBusiness || null}
                initialSubTab={initialSubTab as any}
                onAddTransaction={() => {}}
                onAddForensicLog={() => {}}
                onAddEvent={() => {}}
              />
            )}

            {normalizedActiveTab === "cfo" && (
              <AiCfoAssistant
                currentBusiness={liveBusiness || null}
                currentBranch={liveBranches[0] || null}
                employees={employees}
                ledgerTransactions={ledgerTransactions}
                payrollRecords={payrollRecords}
                attendanceRecords={attendanceRecords}
                departments={liveDepartments}
                branches={liveBranches}
              />
            )}

            {normalizedActiveTab === "documents" && (
              <DocumentsManager
                currentRole={currentRole}
                currentUser={{ name: resolvedUserName || authUser?.displayName || "Administrateur", id: authUser?.uid || "usr_1" }}
                currentUserId={authUser?.uid}
                current_business_id={resolvedBusinessId}
                businessName={liveBusiness?.name || ""}
                employees={employees || []}
                employeeContracts={employeeContracts || []}
                onAddEmployeeContract={async (contract) => {
                  try {
                    await EmployeeRepository.saveContract(contract, authUser);
                  } catch (err) {
                    console.error("[DashboardShell] Error saving employee contract:", err);
                  }
                }}
                onUpdateEmployeeContract={async (contract) => {
                  try {
                    await EmployeeRepository.saveContract(contract, authUser);
                  } catch (err) {
                    console.error("[DashboardShell] Error updating employee contract:", err);
                  }
                }}
                onDeleteEmployeeContract={async (contractId) => {
                  try {
                    await EmployeeRepository.deleteContract(contractId);
                  } catch (err) {
                    console.error("[DashboardShell] Error deleting employee contract:", err);
                  }
                }}
              />
            )}

            {normalizedActiveTab === "employeeSpace" && (
              <MyWorkspace
                employee={
                  employees.find((e) => 
                    (e.firebase_uid && authUser?.uid && e.firebase_uid === authUser.uid) || 
                    (e.id && authUser?.uid && e.id === authUser.uid) ||
                    (e.email && authUser?.email && e.email.toLowerCase().trim() === authUser.email.toLowerCase().trim())
                  )
                }
                employees={employees}
                branches={liveBranches}
                departments={liveDepartments}
                attendanceRecords={attendanceRecords}
                attendanceLoading={attendanceLoading}
                attendanceError={attendanceError}
                onRetryAttendance={retryAttendance}
                scopedTeamLeaves={scopedLeaves}
                allowedTeamEmployeeIds={allowedTeamEmployeeIds}
                attendanceTimezone={attendanceTimezone}
                payrollRecords={payrollRecords}
                payrollCycles={payrollCycles}
                salaryAdvances={salaryAdvances}
                payrollBonuses={payrollBonuses}
                payrollDeductions={payrollDeductions}
                leaves={leaves}
                events={events}
                forensicLogs={forensicLogs}
                transactions={currentRole === "EMPLOYEE" ? [] : ledgerTransactions}
                employeeBadges={employeeBadges}
                employeeContracts={employeeContracts}
                businessSettings={workspaceBusinessSettings}
                attendanceRules={attendanceRules}
                onAddAttendanceSim={() => {}}
                onAddLeaveRequestSim={() => {}}
                language="fr"
              />
            )}

            {normalizedActiveTab === "forensic" && (
              currentRole === "SUPER_ADMIN" ? (
                <ConnectedForensicLogs />
              ) : (
                <AccessDenied requiredRole="SUPER_ADMIN" message="Le registre d'audit forensique immuable est strictly réservé au Super Admin." />
              )
            )}

            {normalizedActiveTab === "notifications" && (
              <NotificationsCenter
                currentRole={currentRole}
                currentUser={{ name: authUser?.displayName || "Administrateur", id: authUser?.uid || "usr_1" }}
                current_business_id={resolvedBusinessId}
                events={events}
                readIds={[]}
                setReadIds={() => {}}
              />
            )}

            {normalizedActiveTab === "settings" && (
              <BusinessAdministrationCenter
                currentRole={currentRole}
                businessId={resolvedBusinessId}
              />
            )}

            {normalizedActiveTab === "reliability" && (
              currentRole === "SUPER_ADMIN" ? (
                <EventStreamPage
                  events={events}
                  current_business_id={resolvedBusinessId}
                  isOffline={false}
                  onReplayEvent={() => {}}
                  onClearDlq={() => {}}
                />
              ) : (
                <AccessDenied requiredRole="SUPER_ADMIN" message="Le module de fiabilité et DLQ plateforme est strictement réservé au Super Admin." />
              )
            )}

            {normalizedActiveTab === "health" && (
              currentRole === "SUPER_ADMIN" ? (
                <SystemHealthConsole
                  current_business_id={resolvedBusinessId}
                  employees={employees}
                  departments={liveDepartments}
                  branches={liveBranches}
                  ledgerTransactions={ledgerTransactions}
                  employeeContracts={[]}
                  employeeBadges={[]}
                  invitations={[]}
                  onAddForensicLog={() => {}}
                />
              ) : (
                <AccessDenied requiredRole="SUPER_ADMIN" message="La console de santé globale du système est strictement réservée au Super Admin." />
              )
            )}

            {normalizedActiveTab === "recovery" && (
              currentRole === "SUPER_ADMIN" ? (
                <DisasterRecovery
                  current_business_id={resolvedBusinessId}
                  currentRole={currentRole}
                />
              ) : (
                <AccessDenied requiredRole="SUPER_ADMIN" message="Le plan de reprise d'activité (DRP) est strictement réservé au Super Admin." />
              )
            )}

            {normalizedActiveTab === "onboarding" && (
              <EnterpriseSetupWizard />
            )}
            </>
            )}
          </Suspense>
        </EnterpriseErrorBoundary>
      </main>
      </div>

      {/* 4. Quick Action Command Palette (⌘K) */}
      <QuickActionMenu
        isOpen={isCommandPaletteOpen}
        onClose={() => setIsCommandPaletteOpen(false)}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        actions={filteredActions}
        onExecute={executeAction}
      />

      {/* 5. Notification Center Slide-Over Drawer */}
      {isNotificationsOpen && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs transition-opacity animate-in fade-in duration-200">
          <div className="w-full max-w-lg h-full bg-slate-900 border-l border-slate-800 shadow-2xl flex flex-col relative z-10 overflow-hidden">
            <div className="flex items-center justify-between p-4 bg-slate-950/80 border-b border-slate-800">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-300">Centre de Notifications</span>
              <button
                type="button"
                onClick={() => setIsNotificationsOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                title="Fermer"
              >
                ✕
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <Suspense fallback={<div className="p-8 text-center text-xs text-slate-500">Chargement des notifications...</div>}>
                <NotificationsCenter
                  currentRole={currentRole}
                  currentUser={{ name: resolvedUserName, id: authUser?.uid || "usr_1" }}
                  current_business_id={resolvedBusinessId}
                  events={events}
                  readIds={[]}
                  setReadIds={() => {}}
                  onCloseDrawer={() => setIsNotificationsOpen(false)}
                />
              </Suspense>
            </div>
          </div>
        </div>
      )}

      {/* 6. User Profile Modal */}
      {isEditProfileModalOpen && (
        <EditProfileModal
          isOpen={isEditProfileModalOpen}
          onClose={() => setIsEditProfileModalOpen(false)}
          currentUser={dbEmployee || (identity?.employee as any) || null}
        />
      )}

      {/* 7. Support & Help Center Modal */}
      {isHelpModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-xs animate-in fade-in duration-200">
          <div className="relative z-10 w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <HelpCircle className="w-4 h-4 text-amber-400" />
                <span>Centre d'Aide & Support FINOPS</span>
              </h3>
              <button
                type="button"
                onClick={() => setIsHelpModalOpen(false)}
                className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
                title="Fermer"
              >
                ✕
              </button>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Besoin d'assistance technique, de conseils de paramétrage ou de formation sur vos modules FINOPS ERP ?
            </p>
            <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 space-y-2 text-xs">
              <div className="flex justify-between items-center text-slate-300">
                <span className="font-medium text-slate-400">Support Technique:</span>
                <span className="font-mono text-indigo-400">support@finops-erp.com</span>
              </div>
              <div className="flex justify-between items-center text-slate-300">
                <span className="font-medium text-slate-400">Délai SLA Réponse:</span>
                <span className="text-emerald-400 font-semibold">&lt; 2 Heures (Haute Priorité)</span>
              </div>
            </div>
            <div className="pt-2 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setIsHelpModalOpen(false);
                  setActiveTab("training");
                }}
                className="px-3 py-2 bg-indigo-600/20 text-indigo-300 border border-indigo-500/30 rounded-xl hover:bg-indigo-600/30 text-xs font-semibold cursor-pointer transition-colors"
              >
                Accéder aux Formations
              </button>
              <button
                type="button"
                onClick={() => setIsHelpModalOpen(false)}
                className="px-3 py-2 bg-slate-800 text-slate-200 rounded-xl hover:bg-slate-700 text-xs font-bold cursor-pointer transition-colors"
              >
                Fermer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Employee Profile Modal */}
      {focusedEmployeeIdForProfile && (
        <EmployeeProfileDialog
          employee={employees.find((e) => e.id === focusedEmployeeIdForProfile) || null}
          isOpen={!!focusedEmployeeIdForProfile}
          onClose={() => setFocusedEmployeeIdForProfile(null)}
          businessName={liveBusiness?.name || "Tek Pou Nou S.A."}
          payrollRecords={payrollRecords}
          ledgerTransactions={ledgerTransactions}
        />
      )}
    </div>
  );
}

export default DashboardShell;

