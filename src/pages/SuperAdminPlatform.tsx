import React, { useState, useEffect, useCallback, Suspense, lazy } from "react";
import { 
  Building2, 
  ShieldCheck, 
  Database, 
  Activity, 
  Plus, 
  Lock,
  Layers,
  FileText,
  Radio,
  Clock,
  Loader2,
  CreditCard
} from "lucide-react";
import { 
  useTenantManagement, 
  useSystemHealth, 
  TenantListTable, 
  TenantDetailsDrawer, 
  CreateTenantModal, 
  SystemHealthCards, 
  GlobalAuditLogViewer,
  AdminPendingBusinesses
} from "./superadmin";
import { lazyWithRetry } from "../utils/lazyWithRetry";
import { SubscriptionPlanRepository, SubscriptionPlanDocument, SubscriptionRepository } from "../repositories";
import { SubscriptionService } from "../services/billing/SubscriptionService";
import { auth, db } from "../lib/firebase";
import { onAuthStateChanged } from "firebase/auth";
import { collection, onSnapshot, getDocs, query, limit } from "firebase/firestore";
import { toast } from "sonner";
import { isFirestoreQuotaExhausted, isQuotaExceededError, markFirestoreQuotaExceeded } from "../utils/resilientFirestore";
import { isAuthorizedSuperAdminSession } from "./superadmin/hooks/useTenantManagement";
import { useIdentity } from "../modules/identity/IdentityContext";

// Lazy-load heavyweight sub-modules for performance & resilient dynamic loading
const SuperAdminPlanManager = lazyWithRetry(() => 
  import("../components/superadmin/SuperAdminPlanManager").then((m: any) => ({ default: m.SuperAdminPlanManager || m.default }))
);
const SuperAdminSecurityCenter = lazyWithRetry(() => 
  import("../components/superadmin/SuperAdminSecurityCenter").then((m: any) => ({ default: m.SuperAdminSecurityCenter || m.default }))
);
const SuperAdminPaymentMethodRegistry = lazyWithRetry(() => 
  import("../components/superadmin/SuperAdminPaymentMethodRegistry").then((m: any) => ({ default: m.SuperAdminPaymentMethodRegistry || m.default }))
);
const SystemHealthConsole = lazyWithRetry(() => 
  import("./SystemHealthConsole").then((m: any) => ({ default: m.SystemHealthConsole || m.default }))
);
const EventStreamPage = lazyWithRetry(() => 
  import("./reliability/EventStreamPage").then((m: any) => ({ default: m.EventStreamPage || m.default }))
);
const DisasterRecovery = lazyWithRetry(() => 
  import("../components/DisasterRecovery").then((m: any) => ({ default: m.DisasterRecovery || m.default }))
);

function TabLoadingFallback({ message = "Chargement du module..." }: { message?: string }) {
  return (
    <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-12 flex flex-col items-center justify-center space-y-3">
      <Loader2 className="w-7 h-7 text-indigo-400 animate-spin" />
      <span className="text-xs font-medium text-slate-400">{message}</span>
    </div>
  );
}

export interface SuperAdminPlatformProps {
  initialTab?: string;
}

export function SuperAdminPlatform({ initialTab = "tenants" }: SuperAdminPlatformProps) {
  // Normalize initialTab
  const resolvedInitialTab = initialTab === "system/reliability" ? "reliability" : initialTab;
  const [activeTab, setActiveTab] = useState<string>(resolvedInitialTab);

  useEffect(() => {
    if (initialTab) {
      setActiveTab(initialTab === "system/reliability" ? "reliability" : initialTab);
    }
  }, [initialTab]);

  // 1. Tenant Management Hook
  const {
    tenants,
    allUsers,
    allEmployees,
    filteredTenants,
    loading: loadingTenants,
    error: tenantsError,
    searchQuery,
    setSearchQuery,
    statusFilter,
    setStatusFilter,
    selectedTenant,
    setSelectedTenant,
    isCreateModalOpen,
    setIsCreateModalOpen,
    toggleTenantStatus,
    approveTenant,
    rejectTenant,
    updateTenantPlan,
    createTenant,
  } = useTenantManagement();

  // SSOT Listeners for Global Infrastructure Components (strictly gated on coherent authenticated SUPER_ADMIN)
  const { identity, loading: identityLoading } = useIdentity();
  const [authUid, setAuthUid] = useState<string | null>(() => auth.currentUser?.uid || null);
  const [events, setEvents] = useState<any[]>([]);
  const [departments, setDepartments] = useState<any[]>([]);
  const [branches, setBranches] = useState<any[]>([]);
  const [invitations, setInvitations] = useState<any[]>([]);
  const [employeeContracts, setEmployeeContracts] = useState<any[]>([]);
  const [employeeBadges, setEmployeeBadges] = useState<any[]>([]);

  useEffect(() => {
    const unsubAuth = onAuthStateChanged(auth, (fbUser) => {
      setAuthUid(fbUser?.uid || null);
    });
    return () => unsubAuth();
  }, []);

  const canQueryPlatformCollections = isAuthorizedSuperAdminSession(
    authUid,
    identity?.role || null,
    identity?.user_uid || null,
    identityLoading
  );

  useEffect(() => {
    let active = true;
    if (!canQueryPlatformCollections) {
      setEvents([]);
      setDepartments([]);
      setBranches([]);
      setInvitations([]);
      setEmployeeContracts([]);
      setEmployeeBadges([]);
      return;
    }
    if (isFirestoreQuotaExhausted()) return;

    const unsubEvents = onSnapshot(
      query(collection(db, "events"), limit(150)),
      (snap) => setEvents(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
      (err) => {
        if (isQuotaExceededError(err)) markFirestoreQuotaExceeded();
        console.warn("[SuperAdminPlatform] Events listener warning:", err);
      }
    );

    // Load global metadata collections once with strict bounds instead of holding 5 unbounded 24/7 live listeners
    const loadStaticGlobalCollections = async () => {
      const fetchBounded = async (colName: string, setter: (rows: any[]) => void) => {
        if (isFirestoreQuotaExhausted()) return;
        try {
          const snap = await getDocs(query(collection(db, colName), limit(200)));
          if (active) {
            setter(snap.docs.map(d => ({ id: d.id, ...d.data() })));
          }
        } catch (err) {
          if (isQuotaExceededError(err)) markFirestoreQuotaExceeded();
          console.warn(`[SuperAdminPlatform] ${colName} fetch warning:`, err);
        }
      };

      await Promise.all([
        fetchBounded("departments", setDepartments),
        fetchBounded("branches", setBranches),
        fetchBounded("invitations", setInvitations),
        fetchBounded("employee_contracts", setEmployeeContracts),
        fetchBounded("employee_badges", setEmployeeBadges),
      ]);
    };

    loadStaticGlobalCollections();

    return () => {
      active = false;
      unsubEvents();
    };
  }, [canQueryPlatformCollections]);

  // 2. System Health & Telemetry Hook
  const { metrics, auditLogs, loadingAudit } = useSystemHealth();

  // 3. Subscription Plans State & Synchronizer
  const [plans, setPlans] = useState<SubscriptionPlanDocument[]>([]);

  const loadPlans = useCallback(async () => {
    try {
      const loadedPlans = await SubscriptionPlanRepository.getAllPlans();
      setPlans(loadedPlans);
    } catch (err) {
      console.warn("[SuperAdminPlatform] Error loading subscription plans:", err);
    }
  }, []);

  useEffect(() => {
    loadPlans();
  }, [loadPlans]);

  const getAuthenticatedSuperAdminActor = () => ({
    uid: auth.currentUser?.uid || "super_admin_unknown",
    email: auth.currentUser?.email || "",
    name: auth.currentUser?.displayName || auth.currentUser?.email || "Super Admin",
    role: "SUPER_ADMIN",
  });

  const handleSavePlan = useCallback(async (plan: SubscriptionPlanDocument) => {
    try {
      await SubscriptionPlanRepository.savePlan(plan, getAuthenticatedSuperAdminActor());
      await loadPlans();
      toast.success(`Forfait ${plan.name} enregistré avec succès.`);
    } catch (err) {
      console.error("Failed to save plan:", err);
      toast.error("Échec de l'enregistrement du forfait.");
    }
  }, [loadPlans]);

  const handleDeletePlan = useCallback(async (planId: string) => {
    try {
      await SubscriptionPlanRepository.deletePlan(planId, getAuthenticatedSuperAdminActor());
      await loadPlans();
      toast.success("Forfait supprimé.");
    } catch (err) {
      console.error("Failed to delete plan:", err);
      toast.error("Échec de la suppression du forfait.");
    }
  }, [loadPlans]);

  const handleArchivePlan = useCallback(async (planId: string) => {
    try {
      await SubscriptionPlanRepository.archivePlan(planId, getAuthenticatedSuperAdminActor());
      await loadPlans();
      toast.success("Forfait archivé (abonnés existants préservés).");
    } catch (err) {
      console.error("Failed to archive plan:", err);
      toast.error("Échec de l'archivage du forfait.");
    }
  }, [loadPlans]);

  const handleSeedDefaults = useCallback(async () => {
    try {
      await SubscriptionPlanRepository.seedDefaultPlans();
      await loadPlans();
      toast.success("Catalogue de forfaits réinitialisé avec les normes standards.");
    } catch (err) {
      console.error("Failed to seed default plans:", err);
      toast.error("Échec de la réinitialisation des forfaits.");
    }
  }, [loadPlans]);

  const handleAssignTenantPlan = useCallback(async (companyId: string, planId: string) => {
    try {
      const result = await SubscriptionService.upgradePlan(
        companyId,
        planId,
        getAuthenticatedSuperAdminActor(),
        {
          idempotencyKey: `sa_assign_${companyId}_${planId.toUpperCase()}_${Date.now()}`,
        }
      );
      toast.success(result.message || "Statut et limites de souscription synchronisés avec succès.");
    } catch (err: any) {
      console.error("Failed to assign plan:", err);
      toast.error(err?.message || "Échec de l'affectation du forfait au tenant.");
    }
  }, []);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-6 space-y-6">
      {/* Platform Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-slate-900/80 border border-slate-800 p-5 rounded-2xl backdrop-blur-md">
        <div className="flex items-center gap-3">
          <div className="p-3 bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 rounded-xl">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-white flex items-center gap-2">
              <span>Plateforme Super Admin FINOPS</span>
              <span className="text-[10px] font-semibold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full">
                SaaS Multi-Tenant Root
              </span>
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">
              Supervision globale des instances clientes, intégrité cryptographique et infrastructure.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {activeTab === "tenants" && (
            <button
              type="button"
              onClick={() => setIsCreateModalOpen(true)}
              className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-xs flex items-center gap-1.5 shadow-lg shadow-indigo-900/20 cursor-pointer transition"
            >
              <Plus className="w-4 h-4" /> Nouvelle Organisation
            </button>
          )}
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-800 pb-3 overflow-x-auto text-xs">
        <button
          type="button"
          onClick={() => setActiveTab("tenants")}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-medium transition-all cursor-pointer ${
            activeTab === "tenants"
              ? "bg-indigo-600 text-white shadow-md shadow-indigo-900/30"
              : "text-slate-400 hover:text-white hover:bg-slate-900"
          }`}
        >
          <Building2 className="w-4 h-4" />
          <span>Organisations ({tenants.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("pending")}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-medium transition-all cursor-pointer ${
            activeTab === "pending"
              ? "bg-amber-600 text-white shadow-md shadow-amber-900/30"
              : "text-slate-400 hover:text-white hover:bg-slate-900"
          }`}
        >
          <Clock className="w-4 h-4 text-amber-400" />
          <span>Demandes d'activation</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("plans")}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-medium transition-all cursor-pointer ${
            activeTab === "plans"
              ? "bg-indigo-600 text-white shadow-md shadow-indigo-900/30"
              : "text-slate-400 hover:text-white hover:bg-slate-900"
          }`}
        >
          <Layers className="w-4 h-4" />
          <span>Plans & Licences</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("payment-methods")}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-medium transition-all cursor-pointer ${
            activeTab === "payment-methods"
              ? "bg-indigo-600 text-white shadow-md shadow-indigo-900/30"
              : "text-slate-400 hover:text-white hover:bg-slate-900"
          }`}
        >
          <CreditCard className="w-4 h-4" />
          <span>Modes de Paiement</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("security")}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-medium transition-all cursor-pointer ${
            activeTab === "security"
              ? "bg-indigo-600 text-white shadow-md shadow-indigo-900/30"
              : "text-slate-400 hover:text-white hover:bg-slate-900"
          }`}
        >
          <Lock className="w-4 h-4" />
          <span>Sécurité & Vault</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("health")}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-medium transition-all cursor-pointer ${
            activeTab === "health"
              ? "bg-indigo-600 text-white shadow-md shadow-indigo-900/30"
              : "text-slate-400 hover:text-white hover:bg-slate-900"
          }`}
        >
          <Activity className="w-4 h-4" />
          <span>Santé Système</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("reliability")}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-medium transition-all cursor-pointer ${
            activeTab === "reliability"
              ? "bg-indigo-600 text-white shadow-md shadow-indigo-900/30"
              : "text-slate-400 hover:text-white hover:bg-slate-900"
          }`}
        >
          <Radio className="w-4 h-4" />
          <span>Flux d'Événements</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("forensic")}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-medium transition-all cursor-pointer ${
            activeTab === "forensic"
              ? "bg-indigo-600 text-white shadow-md shadow-indigo-900/30"
              : "text-slate-400 hover:text-white hover:bg-slate-900"
          }`}
        >
          <FileText className="w-4 h-4" />
          <span>Audit Forensique</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("recovery")}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-medium transition-all cursor-pointer ${
            activeTab === "recovery"
              ? "bg-indigo-600 text-white shadow-md shadow-indigo-900/30"
              : "text-slate-400 hover:text-white hover:bg-slate-900"
          }`}
        >
          <Database className="w-4 h-4" />
          <span>Plan de Reprise (DRP)</span>
        </button>
      </div>

      {/* Tab Contents */}
      {activeTab === "tenants" && (
        <div className="space-y-6">
          <SystemHealthCards metrics={metrics} />
          {tenantsError && (
            <div className="bg-red-500/10 border border-red-500/50 p-4 rounded-lg text-red-400 font-mono text-sm">
              Erreur Firestore : {tenantsError}
            </div>
          )}
          <TenantListTable
            tenants={filteredTenants}
            loading={loadingTenants}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            statusFilter={statusFilter}
            onStatusFilterChange={setStatusFilter}
            onSelectTenant={setSelectedTenant}
            onToggleStatus={toggleTenantStatus}
            onApproveTenant={approveTenant}
            onRejectTenant={rejectTenant}
          />
        </div>
      )}

      {activeTab === "pending" && (
        <AdminPendingBusinesses
          onApprovalSuccess={() => {
            setActiveTab("tenants");
          }}
        />
      )}

      {activeTab === "plans" && (
        <Suspense fallback={<TabLoadingFallback message="Chargement du gestionnaire de plans..." />}>
          <SuperAdminPlanManager
            plans={plans}
            companies={tenants}
            allEmployees={allEmployees}
            allUsers={allUsers}
            onSavePlan={handleSavePlan}
            onDeletePlan={handleDeletePlan}
            onArchivePlan={handleArchivePlan}
            onSeedDefaults={handleSeedDefaults}
            onAssignTenantPlan={handleAssignTenantPlan}
          />
        </Suspense>
      )}

      {activeTab === "payment-methods" && (
        <Suspense fallback={<TabLoadingFallback message="Chargement de l'annuaire des modes de paiement..." />}>
          <SuperAdminPaymentMethodRegistry />
        </Suspense>
      )}

      {activeTab === "security" && (
        <Suspense fallback={<TabLoadingFallback message="Chargement du centre de sécurité..." />}>
          <SuperAdminSecurityCenter
            currentUser={{ name: "Super Admin", role: "SUPER_ADMIN" }}
            allUsers={allUsers}
            allAuditLogs={auditLogs}
          />
        </Suspense>
      )}

      {activeTab === "health" && (
        <Suspense fallback={<TabLoadingFallback message="Chargement de la console de santé système..." />}>
          <SystemHealthConsole
            current_business_id="GLOBAL_SYSTEM"
            employees={allEmployees}
            departments={departments}
            branches={branches}
            ledgerTransactions={[]}
            employeeContracts={employeeContracts}
            employeeBadges={employeeBadges}
            invitations={invitations}
          />
        </Suspense>
      )}

      {activeTab === "reliability" && (
        <Suspense fallback={<TabLoadingFallback message="Chargement du flux d'événements & DLQ..." />}>
          <EventStreamPage
            events={events}
            current_business_id="GLOBAL_SYSTEM"
            isOffline={false}
            onReplayEvent={() => {}}
            onClearDlq={() => {}}
          />
        </Suspense>
      )}

      {activeTab === "forensic" && (
        <GlobalAuditLogViewer logs={auditLogs} loading={loadingAudit} />
      )}

      {activeTab === "recovery" && (
        <Suspense fallback={<TabLoadingFallback message="Chargement du module de reprise d'activité..." />}>
          <DisasterRecovery current_business_id="GLOBAL_SYSTEM" currentRole="SUPER_ADMIN" />
        </Suspense>
      )}

      {/* Drawers & Modals */}
      {selectedTenant && (
        <TenantDetailsDrawer
          tenant={selectedTenant}
          onClose={() => setSelectedTenant(null)}
          onUpdatePlan={handleAssignTenantPlan}
          onApproveTenant={approveTenant}
          onRejectTenant={rejectTenant}
        />
      )}

      {isCreateModalOpen && (
        <CreateTenantModal
          isOpen={isCreateModalOpen}
          onClose={() => setIsCreateModalOpen(false)}
          onCreate={createTenant}
        />
      )}
    </div>
  );
}

export default SuperAdminPlatform;
