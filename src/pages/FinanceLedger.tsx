import React, { useState, useEffect } from 'react';
import { Filter, Database, Sparkles, Plus, Loader2, Layers, TrendingUp, Building2, Vault, FileText, Lock } from 'lucide-react';
import { Employee, LedgerTransaction, ERPEvent, ForensicLog, Role, Branch, Business, Department } from '../types';
import LedgerHeader from '../components/ledger/LedgerHeader';
import FilterToolbar from '../components/ledger/FilterToolbar';
import DoubleEntryTable from '../components/ledger/DoubleEntryTable';
import CreateTransactionDialog from '../components/ledger/CreateTransactionDialog';
import BulkTransactionImportDialog from '../components/ledger/BulkTransactionImportDialog';
import CompensationDialog from '../components/ledger/CompensationDialog';
import DataIntegrityDialog from '../components/ledger/DataIntegrityDialog';
import AICFOAnalysisSheet from '../components/ledger/AICFOAnalysisSheet';
import { FinancialDashboard } from '../components/ledger/FinancialDashboard';
import { BankReconciliationConsole } from '../components/ledger/BankReconciliationConsole';
import { CashConsole } from '../components/cash/CashConsole';
import { ReportCenterConsole } from '../components/reports/ReportCenterConsole';
import { LedgerRepository } from '../repositories/LedgerRepository';
import { LedgerFilterParams } from '../components/ledger/types';
import { generateSignature, getLocalIP } from '../data';
import * as xlsx from 'xlsx';
import { toast } from 'sonner';
import { useI18n, useTranslate } from '../i18n';
import { resolveDepartmentName } from '../utils/nameResolvers';
import { filterLedgerTransactions, calculateLedgerSummary, LedgerFilterContext } from '../services/cfo/LedgerFilterEngine';
import { LedgerSeedService } from '../services/cfo/LedgerSeedService';
import { detectOrphanTransactions, COST_CENTER_DEFAULT, sanitizeAndEnrichLedgerTransaction, TransactionSanitizationContext } from '../services/AccountingEngine';
import { useFilters } from '../hooks/useFilters';
import { useAuth } from '../hooks/useAuth';
import { auth } from '../lib/firebase';
import { TransactionMappingEngine } from '../services/cash/transactionMappingEngine';
import { EventBus } from '../modules/runtime/EventBus';
import {
  EXECUTIVE_RBAC_ROLES,
  extractRawOperationalProfileFromRecord,
  validateRoleOperationalProfileCompatibility,
  isBranchScopedTellerRole,
  normalizeRole
} from '../domains/rbac/operationalProfilePolicy';
import { PermissionService } from '../services/PermissionService';

export type FinanceLedgerView =
  | 'TRANSACTIONS'
  | 'FINANCIAL_STATEMENTS'
  | 'BANK_RECONCILIATION'
  | 'CASH_MANAGEMENT'
  | 'REPORT_CENTER';

export interface ResolveFinanceLedgerViewsInput {
  hasAccountingModule: boolean;
  hasCashModule: boolean;
  hasBiModule: boolean;
  canAccessAccountingLedger: boolean;
  canAccessCashModule: boolean;
  canViewReports: boolean;
  isTellerRole: boolean;
  isSuperAdmin?: boolean;
}

/**
 * Pure SSOT resolver for the 5 FinanceLedger views (Gate 24).
 * Uses ONLY the 12 canonical SaaS modules:
 * - TRANSACTIONS, FINANCIAL_STATEMENTS, BANK_RECONCILIATION -> accounting
 * - CASH_MANAGEMENT -> cashManagement
 * - REPORT_CENTER -> bi
 */
export function resolveAllowedFinanceLedgerViews(
  input: ResolveFinanceLedgerViewsInput
): FinanceLedgerView[] {
  const bypass = Boolean(input.isSuperAdmin);
  const allowAccounting = input.canAccessAccountingLedger && (bypass || input.hasAccountingModule);
  const allowCash = input.canAccessCashModule && (bypass || input.hasCashModule);
  const allowReports = input.canViewReports && (bypass || input.hasBiModule);

  if (input.isTellerRole) {
    return allowCash ? ['CASH_MANAGEMENT'] : [];
  }

  const allowed: FinanceLedgerView[] = [];
  if (allowAccounting) {
    allowed.push('TRANSACTIONS', 'FINANCIAL_STATEMENTS', 'BANK_RECONCILIATION');
  }
  if (allowCash) {
    allowed.push('CASH_MANAGEMENT');
  }
  if (allowReports) {
    allowed.push('REPORT_CENTER');
  }
  return allowed;
}

const DEFAULT_GL_FILTERS: LedgerFilterParams = {
  type: ['ALL'],
  category: 'ALL',
  branchId: ['ALL'],
  departmentId: ['ALL'],
  employeeId: ['ALL'],
  period: 'ALL',
  search: '',
  startDate: '',
  endDate: ''
};

interface FinanceLedgerProps {
  currentRole: Role;
  current_business_id: string;
  currentBranchId: string | null;
  employees: Employee[];
  ledgerTransactions: LedgerTransaction[];
  onAddTransaction: (t: LedgerTransaction) => void;
  onReverseTransaction?: (t: LedgerTransaction) => void;
  onAddForensicLog: (log: ForensicLog) => void;
  onAddEvent: (ev: ERPEvent) => void;
  currentBusiness: Business;
  branches: Branch[];
  departments: Department[];
  selectedMonth: number | string;
  initialView?: 'TRANSACTIONS' | 'FINANCIAL_STATEMENTS' | 'BANK_RECONCILIATION' | 'CASH_MANAGEMENT' | 'REPORT_CENTER';
}

export default function FinanceLedger({
  currentRole,
  current_business_id,
  currentBranchId,
  employees,
  ledgerTransactions,
  onAddTransaction,
  onReverseTransaction,
  onAddForensicLog,
  onAddEvent,
  currentBusiness,
  branches,
  departments,
  selectedMonth,
  initialView = 'TRANSACTIONS'
}: FinanceLedgerProps) {
  const { language } = useI18n();
  const tText = useTranslate();
  const { user: authUser, dbUser, dbEmployee, identity } = useAuth();

  const [entitlementTick, setEntitlementTick] = useState(0);
  useEffect(() => {
    return PermissionService.subscribe(() => {
      setEntitlementTick((t) => t + 1);
    });
  }, []);

  const roleUpper = normalizeRole(currentRole);
  const isSuperAdmin = roleUpper === 'SUPER_ADMIN';
  const isTellerRole = isBranchScopedTellerRole(roleUpper) || roleUpper === 'MASTER_HEAD_TELLER';
  const hasPermInit = Boolean(PermissionService.getRole()) && PermissionService.getRole() !== 'UNASSIGNED';

  const hasAccountingModule = isSuperAdmin || PermissionService.hasModule('accounting');
  const hasCashModule = isSuperAdmin || PermissionService.hasModule('cashManagement');
  const hasBiModule = isSuperAdmin || PermissionService.hasModule('bi');
  const hasAiCfoModule = isSuperAdmin || PermissionService.hasModule('aiCfo');

  const roleCanAccounting = ['SUPER_ADMIN', 'OWNER', 'ADMIN', 'MANAGER', 'ACCOUNTANT', 'AUDITOR'].includes(roleUpper);
  const roleCanCash = [
    'SUPER_ADMIN',
    'OWNER',
    'ADMIN',
    'MANAGER',
    'ACCOUNTANT',
    'AUDITOR',
    'MASTER_HEAD_TELLER',
    'HEAD_TELLER',
    'SENIOR_TELLER',
    'JUNIOR_TELLER',
    'TELLER'
  ].includes(roleUpper);
  const roleCanReports = [
    'SUPER_ADMIN',
    'OWNER',
    'ADMIN',
    'MANAGER',
    'ACCOUNTANT',
    'AUDITOR',
    'HEAD_TELLER',
    'MASTER_HEAD_TELLER'
  ].includes(roleUpper);

  const canAccessAccountingLedger =
    roleCanAccounting &&
    (!hasPermInit || PermissionService.can('accounting.view') || PermissionService.can('ledger.view'));
  const canAccessCashModule =
    roleCanCash &&
    (!hasPermInit || PermissionService.can('cash.view'));
  const canViewReports =
    roleCanReports &&
    (!hasPermInit || PermissionService.can('view_reports'));

  const allowedViews = React.useMemo(
    () =>
      resolveAllowedFinanceLedgerViews({
        hasAccountingModule,
        hasCashModule,
        hasBiModule,
        canAccessAccountingLedger,
        canAccessCashModule,
        canViewReports,
        isTellerRole,
        isSuperAdmin
      }),
    [
      hasAccountingModule,
      hasCashModule,
      hasBiModule,
      canAccessAccountingLedger,
      canAccessCashModule,
      canViewReports,
      isTellerRole,
      isSuperAdmin,
      entitlementTick
    ]
  );

  const hasAccountingViewAccess = allowedViews.includes('TRANSACTIONS');
  const hasCashViewAccess = allowedViews.includes('CASH_MANAGEMENT');
  const hasReportViewAccess = allowedViews.includes('REPORT_CENTER');

  const canWriteLedger =
    hasAccountingViewAccess &&
    (hasPermInit
      ? ['SUPER_ADMIN', 'OWNER', 'ADMIN', 'MANAGER', 'ACCOUNTANT'].includes(roleUpper) &&
        (PermissionService.can('ledger.write') || PermissionService.can('write_ledger') || PermissionService.can('journal.post'))
      : isSuperAdmin);
  const canReverseLedger =
    hasAccountingViewAccess &&
    (hasPermInit
      ? (PermissionService.can('journal.reverse') || PermissionService.can('ledger.reverse'))
      : isSuperAdmin);
  const canDeleteLedger =
    hasAccountingViewAccess &&
    (hasPermInit ? PermissionService.can('journal.delete') : isSuperAdmin);
  const canExportLedger =
    hasAccountingViewAccess &&
    (hasPermInit
      ? (PermissionService.can('export_reports') || PermissionService.can('reports.export'))
      : canAccessAccountingLedger);
  const canImportLedgerCsv =
    hasAccountingViewAccess &&
    ['SUPER_ADMIN', 'OWNER', 'ADMIN', 'MANAGER'].includes(roleUpper) &&
    (!hasPermInit || canWriteLedger);
  const canUseAiCfo =
    hasAccountingViewAccess &&
    hasAiCfoModule &&
    (!hasPermInit || PermissionService.can('aicfo.use'));

  const currentEmployee = React.useMemo(() => {
    const uid = authUser?.uid || auth.currentUser?.uid;
    const email = (authUser?.email || auth.currentUser?.email || '').toLowerCase().trim();
    const matched = employees.find(
      (e) =>
        (uid && (e.firebase_uid === uid || (e as any).uid === uid || e.id === uid)) ||
        (email && (e.email || '').toLowerCase().trim() === email)
    );
    if (matched) return matched;
    const fallbackEmp = (dbEmployee || identity?.employee || null) as Employee | null;
    if (fallbackEmp && (!current_business_id || !fallbackEmp.business_id || fallbackEmp.business_id === current_business_id)) {
      return fallbackEmp;
    }
    return undefined;
  }, [employees, authUser, dbEmployee, identity?.employee, current_business_id]);

  const cashConsoleEmployees = React.useMemo(() => {
    if (!currentEmployee) return employees;
    const exists = employees.some((e) => e && e.id === currentEmployee.id);
    return exists ? employees : [currentEmployee, ...employees];
  }, [employees, currentEmployee]);

  const resolvedCashBranchId =
    currentBranchId ||
    String((currentEmployee as any)?.branch_id || (currentEmployee as any)?.branchId || '').trim() ||
    '';

  const authorizedBranchIdsFromProfile = React.useMemo(() => {
    const candidate = (dbUser || identity?.userProfile || null) as Record<string, unknown> | null;
    if (!candidate) return [] as string[];
    const profileBiz = String(
      candidate.business_id || candidate.businessId || candidate.tenant_id || candidate.tenantId || ''
    ).trim();
    if (current_business_id && profileBiz && profileBiz !== current_business_id) {
      return [] as string[];
    }
    const collect = (raw: unknown): string[] =>
      Array.isArray(raw)
        ? raw.map((v) => String(v || '').trim()).filter(Boolean)
        : [];
    return Array.from(
      new Set([
        ...collect(candidate.authorizedBranchIds),
        ...collect(candidate.authorized_branch_ids),
        ...collect(candidate.authorizedBranches),
        ...collect(candidate.authorized_branches)
      ])
    );
  }, [dbUser, identity?.userProfile, current_business_id]);

  const currentEmployeeProfileInfo = React.useMemo(
    () =>
      currentEmployee
        ? extractRawOperationalProfileFromRecord(currentEmployee as unknown as Record<string, unknown>)
        : { hasValue: false, rawValue: undefined, conflict: false },
    [currentEmployee]
  );

  const currentOperationalProfile = currentEmployeeProfileInfo.conflict
    ? null
    : typeof currentEmployeeProfileInfo.rawValue === 'string'
      ? currentEmployeeProfileInfo.rawValue
      : null;
  
  // Centralized SSOT Filter Store for General Ledger
  const {
    filters,
    setFilterGroup: setFilters,
    resetFilters: handleResetFilters,
    setPeriod,
    setDateRange
  } = useFilters<LedgerFilterParams>('gl', DEFAULT_GL_FILTERS);

  // Compute overall min and max date across all available transactions for quick-filter alignment
  const allTxDates = React.useMemo(() => {
    if (!ledgerTransactions || ledgerTransactions.length === 0) return { min: '', max: '' };
    const dates = ledgerTransactions
      .map(t => t.date ? t.date.substring(0, 10) : '')
      .filter(Boolean)
      .sort();
    return {
      min: dates[0] || '',
      max: dates[dates.length - 1] || ''
    };
  }, [ledgerTransactions]);

  // Subscribe to EventBus for automatic filter alignment post GL import
  useEffect(() => {
    const unsubscribe = EventBus.subscribe('GL_IMPORT_COMPLETED', (event) => {
      console.debug("[Audit Step 3: Event Listen] Événement reçu dans FinanceLedger", {
        eventBusinessId: event.businessId,
        currentBusinessId: current_business_id,
        payload: event.payload
      });

      if (event.businessId === current_business_id) {
        const payload = event.payload as any;
        if (payload?.startDate && payload?.endDate) {
          console.debug(`[Audit Step 3: State Update] Updating GL filter date range to startDate: ${payload.startDate}, endDate: ${payload.endDate}`);
          setDateRange(payload.startDate, payload.endDate);
          toast.success(
            tText(`Filtres du Grand Livre ajustés automatiquement du ${payload.startDate} au ${payload.endDate} pour afficher les ${payload.importedCount || ''} écritures importées.`),
            { duration: 7000 }
          );
        }
      }
    });
    return () => unsubscribe();
  }, [current_business_id, setDateRange, tText]);

  const [showCreate, setShowCreate] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showCompensation, setShowCompensation] = useState(false);
  const [showAiCfo, setShowAiCfo] = useState(false);
  const [showDataIntegrity, setShowDataIntegrity] = useState(false);
  const [currentView, setCurrentView] = useState<FinanceLedgerView>(() => {
    if (isTellerRole) return 'CASH_MANAGEMENT';
    if (allowedViews.includes(initialView)) return initialView;
    return allowedViews[0] || initialView;
  });

  // Synchronize initialView changes only when permitted; otherwise redirect to first allowed view (no loop).
  useEffect(() => {
    if (isTellerRole) {
      if (currentView !== 'CASH_MANAGEMENT') {
        setCurrentView('CASH_MANAGEMENT');
      }
      return;
    }
    if (allowedViews.length === 0) return;

    if (initialView && allowedViews.includes(initialView)) {
      if (currentView !== initialView) {
        setCurrentView(initialView);
      }
    } else if (!allowedViews.includes(currentView)) {
      setCurrentView(allowedViews[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialView, isTellerRole, allowedViews.join('|')]);

  // Guaranteed safe view on every render (prevents mounting forbidden components even before effect fires)
  const effectiveView: FinanceLedgerView | null =
    allowedViews.length === 0
      ? null
      : allowedViews.includes(currentView)
      ? currentView
      : allowedViews[0];
  const [isSeeding, setIsSeeding] = useState(false);
  const [seedError, setSeedError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [isCleaningOrphans, setIsCleaningOrphans] = useState(false);

  const orphanTransactions = React.useMemo(() => {
    return detectOrphanTransactions(ledgerTransactions, current_business_id);
  }, [ledgerTransactions, current_business_id]);

  const handleCleanOrphans = async () => {
    if (orphanTransactions.length === 0) {
      toast.info(tText("Aucune écriture orpheline détectée."));
      return;
    }
    try {
      setIsCleaningOrphans(true);
      const defaultBranch = (branches.find(b => b.business_id === current_business_id) as any)?.cost_center_id || branches[0]?.id || COST_CENTER_DEFAULT;
      const res = await LedgerRepository.cleanOrphanTransactions(
        current_business_id,
        defaultBranch,
        { role: currentRole, business_id: current_business_id },
        {
          branches,
          departments,
          employees,
          defaultBranchId: branches[0]?.id || "main",
          defaultDepartmentId: departments[0]?.id || "operations",
          defaultCostCenter: defaultBranch
        }
      );
      toast.success(tText(`${res.fixedCount} transaction(s) orpheline(s) corrigée(s) et réaffectée(s) avec succès !`));
    } catch (err: any) {
      toast.error(tText(`Erreur lors du nettoyage des orphelins: ${err?.message || 'Erreur inconnue'}`));
    } finally {
      setIsCleaningOrphans(false);
    }
  };

  const handleToggleSelection = (id: string) => {
    setSelectedIds(prev => 
      prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]
    );
  };

  const handleToggleSelectAll = () => {
    if (selectedIds.length === ledgerSummary.transactionsWithBalance.length && ledgerSummary.transactionsWithBalance.length > 0) {
      setSelectedIds([]);
    } else {
      setSelectedIds(ledgerSummary.transactionsWithBalance.map(tx => tx.id));
    }
  };

  // Adjust filter period when selectedMonth changes explicitly
  useEffect(() => {
    // Audit Step 5 Fix: Do not reset filters if period is 'CUSTOM' (set by date range filter or GL_IMPORT_COMPLETED)
    if (filters.period === 'CUSTOM') {
      console.debug("[Audit Step 5: Filter Preservation] Preserving CUSTOM date range filter", {
        startDate: filters.startDate,
        endDate: filters.endDate,
        period: filters.period
      });
      return;
    }

    if (selectedMonth === 'ALL') {
      if (filters.period !== 'ALL') setPeriod('ALL');
    } else if (typeof selectedMonth === 'number') {
      const now = new Date();
      const year = now.getFullYear();
      const monthStr = String(selectedMonth + 1).padStart(2, '0');
      const targetPeriod = `${year}-${monthStr}`;

      const hasTxInPeriod = (ledgerTransactions || []).some(tx => 
        tx.business_id === current_business_id && tx.date && tx.date.startsWith(targetPeriod)
      );

      // Only switch from 'ALL' if there are transactions in that target month
      if (hasTxInPeriod && filters.period !== targetPeriod) {
        setPeriod(targetPeriod);
      }
    } else if (typeof selectedMonth === 'string' && selectedMonth.trim() && selectedMonth !== 'ALL') {
      const hasTxInPeriod = (ledgerTransactions || []).some(tx => 
        tx.business_id === current_business_id && tx.date && tx.date.startsWith(selectedMonth.trim())
      );
      if (hasTxInPeriod && filters.period !== selectedMonth.trim()) {
        setPeriod(selectedMonth.trim());
      }
    }
  }, [selectedMonth, ledgerTransactions, current_business_id, setPeriod, filters.period, filters.startDate, filters.endDate]);

  // Filter transactions dynamically using SSOT LedgerFilterEngine
  const filterContext: LedgerFilterContext = {
    employees,
    branches,
    departments,
    currentRole,
    currentBranchId,
    businessId: current_business_id
  };

  const strictFiltered = filterLedgerTransactions(ledgerTransactions, filters, filterContext);
  const filteredTransactions = strictFiltered.length === 0 && ledgerTransactions.length > 0 && (filters.period !== 'ALL' || filters.startDate || filters.endDate)
    ? filterLedgerTransactions(ledgerTransactions, { ...filters, period: 'ALL', startDate: '', endDate: '' }, filterContext)
    : strictFiltered;
  const ledgerSummary = calculateLedgerSummary(filteredTransactions);

  // Audit Step 4: Controlled Audit & Diagnostic Logging
  useEffect(() => {
    if (!current_business_id) return;
    console.debug("[Audit Step 4: Query & Filter] FinanceLedger state and Firestore transactions query result", {
      collection: "ledger_transactions",
      businessId: current_business_id,
      rawFirestoreDocsCount: ledgerTransactions?.length || 0,
      filteredCount: filteredTransactions?.length || 0,
      activeFilters: filters,
      firstRawDoc: ledgerTransactions?.[0] ? {
        id: ledgerTransactions[0].id,
        business_id: ledgerTransactions[0].business_id,
        date: ledgerTransactions[0].date,
        amount: ledgerTransactions[0].amount,
        description: ledgerTransactions[0].description
      } : null,
      firstFilteredDoc: filteredTransactions?.[0] ? {
        id: filteredTransactions[0].id,
        business_id: filteredTransactions[0].business_id,
        date: filteredTransactions[0].date,
        amount: filteredTransactions[0].amount,
        description: filteredTransactions[0].description
      } : null
    });
  }, [current_business_id, ledgerTransactions, filteredTransactions, filters]);

  const handleSeedDemoData = async () => {
    setIsSeeding(true);
    setSeedError(null);
    console.log(`[FinanceLedger] Starting handleSeedDemoData for businessId: "${current_business_id}"...`);

    try {
      const firstBranch = branches.find(b => b.business_id === current_business_id)?.id;
      const firstDept = departments.find(d => d.business_id === current_business_id)?.id;
      const firstEmp = employees.find(e => e.business_id === current_business_id)?.id;

      const res = await LedgerSeedService.seedDemoTransactions(
        current_business_id,
        firstBranch,
        firstDept,
        firstEmp
      );

      console.log(`[FinanceLedger] Seed service response:`, res);

      if (res.success > 0) {
        toast.success(tText(`${res.success} transactions de démonstration créées dans Firestore !`));

        // 1. Instantly inject created transactions into local context as immediate state fallback
        if (res.demoTransactions && res.demoTransactions.length > 0) {
          console.log(`[FinanceLedger] Injecting ${res.demoTransactions.length} seeded transactions directly into local context...`);
          res.demoTransactions.forEach((tx) => {
            if (onAddTransaction) {
              onAddTransaction(tx);
            }
          });
        }

        // 2. Clear all active filter constraints (period, search, startDate, endDate) to display newly generated transactions immediately
        console.log(`[FinanceLedger] Resetting filters (period: ALL, startDate: '', endDate: '') to show new transactions...`);
        handleResetFilters();
      } else {
        const errDetail = res.error || "L'écriture en lot dans Firestore a échoué.";
        console.error(`[FinanceLedger] Seeding failed: ${errDetail}`);
        setSeedError(errDetail);
        toast.error(tText(`Échec de la création: ${errDetail}`));
      }
    } catch (err: any) {
      const errMsg = err?.message || 'Erreur inconnue lors de la création des transactions.';
      console.error("[FinanceLedger] Exception during seeding:", err);
      setSeedError(errMsg);
      toast.error(tText(`Erreur: ${errMsg}`));
    } finally {
      setIsSeeding(false);
    }
  };

  const netCashflow = ledgerSummary.netCashflowCents;
  const healthScore = ledgerSummary.healthScore;

  const handleReverseTransaction = async (tx: LedgerTransaction) => {
    if (!canReverseLedger) {
      toast.error(tText("Accès refusé. Vous ne pouvez pas annuler de transaction."));
      return;
    }

    try {
      if (onReverseTransaction) {
        await onReverseTransaction(tx);
      } else {
        await LedgerRepository.reverseTransaction(tx, "user", "User", currentRole);
      }
      toast.success(tText("Transaction contrepassée avec succès. L'écriture d'inversion a été générée."));
    } catch (err: any) {
      toast.error(tText(`Erreur lors de la contrepassation: ${err?.message || 'Erreur inconnue'}`));
    }
  };

  const handleBatchReverseTransactions = async (txs: LedgerTransaction[], reason: string) => {
    if (!canReverseLedger) {
      toast.error(tText("Accès refusé. Vous ne pouvez pas annuler de transactions."));
      return;
    }

    const userId = currentRole === "OWNER" ? "e1" : "system";
    const userName = currentRole === "OWNER" ? "Propriétaire" : "Système";

    try {
      for (const tx of txs) {
        if (onReverseTransaction) {
          await onReverseTransaction(tx);
        } else {
          await LedgerRepository.reverseTransaction(tx, userId, userName, currentRole, reason);
        }
      }
    } catch (err: any) {
      toast.error(tText(`Erreur lors de la contrepassation en lot: ${err?.message || 'Erreur inconnue'}`));
      return;
    }

    onAddForensicLog({
      id: "f_" + Math.random().toString(36).substring(2, 9),
      timestamp: new Date().toISOString(),
      userId: userId,
      userName: userName,
      userRole: currentRole,
      business_id: current_business_id,
      action: "BATCH_REVERSAL_ENTRY_CREATED",
      beforeState: JSON.stringify(txs),
      afterState: JSON.stringify(txs.map(t => ({ id: t.id, status: 'REVERSED' }))),
      ipAddress: getLocalIP(),
      userAgent: window.navigator.userAgent,
      signature: generateSignature({ txs, reason })
    });

    setSelectedIds([]);
    toast.success(`${txs.length} ${tText("transactions ont été contrepassées avec succès !")}`);
  };

  const handleBatchDeleteTransactions = async (txIds: string[]) => {
    if (!canDeleteLedger) {
      toast.error(tText("Accès refusé. Vous n'avez pas les permissions pour supprimer ces écritures."));
      return;
    }

    const userId = currentRole === "OWNER" ? "e1" : "system";
    const userName = currentRole === "OWNER" ? "Propriétaire" : "Système";

    try {
      await LedgerRepository.batchDeleteTransactions(txIds, {
        id: userId,
        uid: userId,
        name: userName,
        role: currentRole,
        business_id: current_business_id
      });

      onAddForensicLog({
        id: "f_" + Math.random().toString(36).substring(2, 9),
        timestamp: new Date().toISOString(),
        userId: userId,
        userName: userName,
        userRole: currentRole,
        business_id: current_business_id,
        action: "BATCH_TRANSACTIONS_DELETED",
        beforeState: JSON.stringify({ count: txIds.length, transactionIds: txIds }),
        afterState: "{}",
        ipAddress: getLocalIP(),
        userAgent: window.navigator.userAgent,
        signature: generateSignature({ txIds, timestamp: Date.now() })
      });

      setSelectedIds([]);
      toast.success(`${txIds.length} ${tText("transaction(s) supprimée(s) définitivement du Grand Livre.")}`);
    } catch (err: any) {
      console.error("[FinanceLedger] Erreur suppression groupée:", err);
      toast.error(tText(`Erreur lors de la suppression: ${err?.message || 'Erreur inconnue'}`));
    }
  };

  const handleSaveTransaction = async (txData: Partial<LedgerTransaction>) => {
    if (!canWriteLedger) {
      toast.error(tText("Accès refusé : votre rôle est en lecture seule ou non autorisé sur le Grand Livre."));
      return;
    }

    // Defense-in-depth: Enforce server-aligned Role x operational_profile boundaries for non-executive roles
    if (!EXECUTIVE_RBAC_ROLES.has(roleUpper) && roleUpper !== 'ACCOUNTANT') {
      if (currentEmployeeProfileInfo.conflict) {
        toast.error(tText("Conflit détecté entre operational_profile et operationalProfile (accès refusé)."));
        return;
      }
      const compat = validateRoleOperationalProfileCompatibility(
        roleUpper,
        currentEmployeeProfileInfo.rawValue,
        { allowLegacyBarberAlias: roleUpper === 'EMPLOYEE', allowMissingForExecutiveOrOversight: false }
      );
      if (!compat.valid || !compat.normalizedProfile) {
        toast.error(tText(compat.reason || "Profil opérationnel manquant ou incompatible avec votre rôle."));
        return;
      }
      if (txData.transaction_type_code || txData.category) {
        const check = TransactionMappingEngine.isOperationAllowedForProfile(
          {
            code: txData.transaction_type_code,
            category: txData.category as any,
            name: txData.description
          },
          compat.normalizedProfile,
          roleUpper
        );
        if (!check.isAllowed) {
          toast.error(tText(check.reason || "Opération non autorisée pour votre profil RH."));
          return;
        }
      }
    }
    
    const context: TransactionSanitizationContext = {
      branches,
      departments,
      employees,
      defaultBranchId: branches[0]?.id || "main",
      defaultDepartmentId: departments[0]?.id || "operations",
      defaultCostCenter: branches[0]?.id || "main"
    };

    const enrichedTx = sanitizeAndEnrichLedgerTransaction(
      {
        ...txData,
        id: txData.id || "tx_" + Math.random().toString(36).substring(2, 9),
        business_id: current_business_id,
        businessId: current_business_id
      },
      current_business_id,
      context
    );

    try {
      await LedgerRepository.save(enrichedTx);
      onAddTransaction(enrichedTx);
      toast.success(tText("Transaction enregistrée et imputée avec succès."));
    } catch (saveErr: any) {
      console.error("[FinanceLedger] Error saving transaction:", saveErr);
      toast.error(tText(`Erreur d'enregistrement: ${saveErr.message || 'Erreur inconnue'}`));
      return;
    }
    
    onAddForensicLog({
      id: "f_" + Math.random().toString(36).substring(2, 9),
      timestamp: new Date().toISOString(),
      userId: "user",
      userName: "User",
      userRole: currentRole,
      business_id: current_business_id,
      action: txData.type === 'COMPENSATION' ? "COMPENSATION_CREATED" : "TRANSACTION_CREATED",
      beforeState: "{}",
      afterState: JSON.stringify(enrichedTx),
      ipAddress: getLocalIP(),
      userAgent: window.navigator.userAgent,
      signature: generateSignature({ newTx: enrichedTx })
    });
  };

  const [isBatchImporting, setIsBatchImporting] = useState(false);
  const [importProgress, setImportProgress] = useState(0);

  const handleCsvImport = async (txs: Partial<LedgerTransaction>[]) => {
    if (!canImportLedgerCsv) {
      toast.error(tText("Accès refusé : import CSV réservé aux gestionnaires comptables autorisés."));
      return;
    }

    setIsBatchImporting(true);
    setImportProgress(0);
    
    const context: TransactionSanitizationContext = {
      branches,
      departments,
      employees,
      defaultBranchId: branches[0]?.id || "main",
      defaultDepartmentId: departments[0]?.id || "operations",
      defaultCostCenter: branches[0]?.id || "main"
    };

    // Canonical zero-orphan relational enrichment prior to bulk write
    const mappedTxs: LedgerTransaction[] = txs.map(txData => 
      sanitizeAndEnrichLedgerTransaction(
        {
          ...txData,
          id: txData.id || "tx_imp_" + Math.random().toString(36).substring(2, 9),
          business_id: current_business_id,
          businessId: current_business_id
        },
        current_business_id,
        context
      )
    );

    const forensicLog: ForensicLog = {
      id: "f_" + Math.random().toString(36).substring(2, 9),
      timestamp: new Date().toISOString(),
      userId: "user",
      userName: "User",
      userRole: currentRole,
      business_id: current_business_id,
      action: "BULK_CSV_IMPORT",
      beforeState: `{}`,
      afterState: `{"importedRecords": ${mappedTxs.length}}`,
      ipAddress: getLocalIP(),
      userAgent: window.navigator.userAgent,
      signature: generateSignature({ importedRecords: mappedTxs.length })
    };

    try {
      const result = await LedgerRepository.bulkImportWithAudit(
        mappedTxs, 
        forensicLog, 
        (completed, total) => {
          const percentage = Math.round((completed / total) * 100);
          setImportProgress(percentage);
        },
        context
      );

      if (result.failed > 0 && result.success === 0) {
        const firstErr = result.errors?.[0]?.error;
        const msg = firstErr?.message || "L'importation a été rejetée par le serveur.";
        toast.error(`Importation échouée: ${msg}`);
        throw new Error(msg);
      }

      if (result.failed > 0) {
        toast.error(`Importation partielle: ${result.success} réussis, ${result.failed} échoués.`);
      } else {
        toast.success(`${result.success} ${tText("transactions importées avec succès.")}`);
      }
      
      // Update local state directly for optimism
      mappedTxs.forEach(tx => onAddTransaction(tx));

      // Auto-adjust date filter range to cover all imported transactions
      const importedDates = mappedTxs
        .map(t => t.date ? t.date.substring(0, 10) : '')
        .filter(Boolean)
        .sort();

      if (importedDates.length > 0) {
        const minD = importedDates[0];
        const maxD = importedDates[importedDates.length - 1];
        setDateRange(minD, maxD);
      }

    } catch (e: any) {
      toast.error(`Erreur critique lors de l'import: ${e.message}`);
      throw e;
    } finally {
      setIsBatchImporting(false);
      setImportProgress(0);
    }
  };

  const handleExportExcel = () => {
    if (filteredTransactions.length === 0) {
      toast.error(tText("Aucune donnée à exporter avec les filtres actuels."));
      return;
    }
    
    // Sort to match table display (newest first)
    const exportData = [...filteredTransactions]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .map(tx => ({
        'ID Transaction': tx.id,
        'Date': tx.date.split('T')[0],
        'Heure': tx.date.split('T')[1]?.substring(0,8) || '',
        'Type': tx.type,
        'Catégorie': tx.category,
        'Description': tx.description,
        'Montant (Cents)': tx.amount_cents,
        'Montant': tx.amount,
        'Devise': tx.currency,
        'Succursale': branches.find(b => b.id === tx.branchId)?.name || tx.branchId,
        'Département': resolveDepartmentName(tx.departmentId || (tx as any).department_id, undefined, departments),
        'Employé lié': tx.employeeName || tx.employeeId || 'N/A',
        'Statut': tx.status,
        'Source': tx.source,
        'Immuable': tx.isImmutable ? 'OUI' : 'NON'
      }));

    const ws = xlsx.utils.json_to_sheet(exportData);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, "Grand Livre");

    // Format header
    const range = xlsx.utils.decode_range(ws['!ref'] as string);
    for (let C = range.s.c; C <= range.e.c; ++C) {
      const address = xlsx.utils.encode_col(C) + "1";
      if (!ws[address]) continue;
      ws[address].v = String(ws[address].v).toUpperCase();
    }
    
    const dateStr = new Date().toISOString().split('T')[0];
    xlsx.writeFile(wb, `finops-ledger-filtered-${dateStr}.xlsx`);
    
    onAddForensicLog({
      id: "f_" + Math.random().toString(36).substring(2, 9),
      timestamp: new Date().toISOString(),
      userId: "user",
      userName: "User",
      userRole: currentRole,
      business_id: current_business_id,
      action: "EXPORT_LEGER_EXCEL",
      beforeState: "{}",
      afterState: `{"exportedRecords": ${exportData.length}}`,
      ipAddress: getLocalIP(),
      userAgent: window.navigator.userAgent,
      signature: generateSignature({ action: "EXPORT_LEGER_EXCEL", count: exportData.length })
    });
  };

  if (!current_business_id) {
    return (
      <div className="flex flex-col flex-1 min-h-[400px] items-center justify-center gap-3 text-slate-500">
        <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
        <p className="text-sm font-medium">{tText("Chargement du grand livre comptable...")}</p>
      </div>
    );
  }

  if (!roleCanAccounting && !roleCanCash && !roleCanReports) {
    return (
      <div id="unauthorized-ledger-pane" className="p-8 bg-slate-900 border border-rose-500/30 rounded-2xl text-center space-y-2">
        <p className="text-base font-bold text-rose-400">Accès Restreint — Grand Livre & Trésorerie</p>
        <p className="text-xs text-slate-400">Votre rôle ({roleUpper || 'INCONNU'}) n'est pas autorisé à consulter ce module.</p>
      </div>
    );
  }

  if (allowedViews.length === 0 || !effectiveView) {
    return (
      <div
        id="finance-ledger-no-modules-pane"
        data-testid="finance-ledger-no-modules"
        className="max-w-xl mx-auto my-8 p-8 bg-slate-900/70 border border-amber-500/30 rounded-2xl text-center space-y-3"
      >
        <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
          <Lock className="w-6 h-6" />
        </div>
        <h2 className="text-lg font-bold text-slate-100">
          {tText("Aucun module financier actif")}
        </h2>
        <p className="text-xs text-slate-400 leading-relaxed">
          {tText("Votre forfait actuel ne donne accès à aucune des vues du module financier (Comptabilité Générale, Caisses & Coffres ou Centre des Rapports). Contactez votre administrateur commercial pour activer les modules souhaités.")}
        </p>
      </div>
    );
  }

  if (isTellerRole) {
    if (initialView !== 'CASH_MANAGEMENT') {
      return (
        <div id="unauthorized-ledger-pane" className="p-8 bg-slate-900 border border-rose-500/30 rounded-2xl text-center space-y-2">
          <p className="text-base font-bold text-rose-400">Accès Restreint — Grand Livre & États Financiers</p>
          <p className="text-xs text-slate-400">Les caissiers et chefs caissiers opèrent uniquement dans le module Caisses & Coffres.</p>
        </div>
      );
    }

    if (!hasCashViewAccess) {
      return (
        <div
          data-testid="finance-ledger-cash-locked"
          className="max-w-xl mx-auto my-8 p-8 bg-slate-900/70 border border-amber-500/30 rounded-2xl text-center space-y-3"
        >
          <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
            <Lock className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-bold text-slate-100">
            {tText("Module Verrouillé — Caisses & Coffres")}
          </h2>
          <p className="text-xs text-slate-400 leading-relaxed">
            {tText("Le module Caisses & Coffres n'est pas activé pour votre forfait actuel.")}
          </p>
        </div>
      );
    }

    return (
      <div className="flex flex-col flex-1 min-h-0 gap-4 font-sans animate-in fade-in w-full">
        <CashConsole
          businessId={current_business_id}
          branchId={resolvedCashBranchId}
          currentUser={{
            id: authUser?.uid || auth.currentUser?.uid || "user_current",
            employeeId: currentEmployee?.id || undefined,
            name: authUser?.displayName || currentEmployee?.name || currentBusiness?.name || "Responsable Caisse",
            role: currentRole,
            email: authUser?.email || auth.currentUser?.email || currentEmployee?.email || undefined,
            branch_id: resolvedCashBranchId || undefined,
            authorizedBranchIds: authorizedBranchIdsFromProfile.length > 0 ? authorizedBranchIdsFromProfile : undefined
          }}
          employees={cashConsoleEmployees}
          branches={branches.filter((b) => b.business_id === current_business_id)}
          departments={departments}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-4 font-sans animate-in fade-in w-full">
      {hasAccountingViewAccess && (
        <div className="shrink-0">
          <LedgerHeader 
            healthScore={healthScore}
            cashflow={netCashflow}
            orphanCount={orphanTransactions.length}
            isCleaningOrphans={isCleaningOrphans}
            onCleanOrphans={canWriteLedger ? handleCleanOrphans : undefined}
            onNewTransaction={() => setShowCreate(true)}
            onImportCsv={() => setShowImport(true)}
            onGenerateReport={handleExportExcel}
            onCompensation={() => setShowCompensation(true)}
            onAiCfo={() => setShowAiCfo(true)}
            onOpenDataIntegrity={() => setShowDataIntegrity(true)}
            canWriteLedger={canWriteLedger}
            canImportCsv={canImportLedgerCsv}
            canUseAiCfo={canUseAiCfo}
            canExportReports={canExportLedger}
          />
        </div>
      )}

      {hasAccountingViewAccess && canWriteLedger && (
        <CreateTransactionDialog 
          isOpen={showCreate}
          onClose={() => setShowCreate(false)}
          branches={branches}
          departments={departments}
          employees={employees}
          current_business_id={current_business_id}
          onSave={handleSaveTransaction}
          currentRole={currentRole}
          currentOperationalProfile={currentOperationalProfile}
        />
      )}

      {hasAccountingViewAccess && canImportLedgerCsv && (
        <BulkTransactionImportDialog 
          isOpen={showImport}
          onClose={() => setShowImport(false)}
          onImport={handleCsvImport}
          onImportCompleted={({ startDate, endDate }) => setDateRange(startDate, endDate)}
          current_business_id={current_business_id}
          branches={branches}
          departments={departments}
          employees={employees}
          ledgerTransactions={ledgerTransactions}
          onAddEvent={onAddEvent}
          onAddForensicLog={onAddForensicLog}
        />
      )}

      {hasAccountingViewAccess && (
        <DataIntegrityDialog 
          isOpen={showDataIntegrity}
          onClose={() => setShowDataIntegrity(false)}
          ledgerTransactions={ledgerTransactions}
          branches={branches}
          departments={departments}
          employees={employees}
          current_business_id={current_business_id}
          onAddForensicLog={onAddForensicLog}
        />
      )}

      {hasAccountingViewAccess && canWriteLedger && (
        <CompensationDialog 
          isOpen={showCompensation}
          onClose={() => setShowCompensation(false)}
          transactions={ledgerTransactions.filter(t => t.business_id === current_business_id)}
          current_business_id={current_business_id}
          onSave={handleSaveTransaction}
        />
      )}

      {/* Import Progress Overlay */}
      {isBatchImporting && (
        <div className="fixed bottom-6 right-6 bg-slate-900 border border-indigo-500/50 p-4 rounded-xl shadow-2xl z-50 w-72">
          <div className="flex justify-between items-center mb-2">
            <span className="text-xs font-bold text-slate-200">Importation en cours...</span>
            <span className="text-xs font-mono text-indigo-400">{importProgress}%</span>
          </div>
          <div className="w-full bg-slate-800 rounded-full h-1.5 overflow-hidden">
            <div className="bg-indigo-500 h-1.5 rounded-full transition-all duration-300" style={{ width: `${importProgress}%` }}></div>
          </div>
        </div>
      )}

      {canUseAiCfo && (
        <AICFOAnalysisSheet 
          isOpen={showAiCfo}
          onClose={() => setShowAiCfo(false)}
          transactionsCount={filteredTransactions.length}
          current_business_id={current_business_id}
        />
      )}

      {hasAccountingViewAccess && (
        <div className="flex flex-col gap-3">
          {/* Unified Filter Toolbar for both Grand Livre and Financial Statements */}
          <FilterToolbar 
            branches={branches.filter(b => b.business_id === current_business_id)}
            departments={departments}
            employees={employees.filter(e => e.business_id === current_business_id)}
            filters={filters}
            onFilterChange={setFilters}
          />

          {ledgerTransactions.length > 0 && filteredTransactions.length === 0 && (
            <div className="bg-amber-950/30 border border-amber-500/30 rounded-xl p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-300 shadow-sm animate-fadeIn">
              <div className="flex items-center gap-2">
                <Filter className="w-4 h-4 text-amber-400 shrink-0" />
                <span>
                  {filters.period && filters.period !== 'ALL' 
                    ? `Aucune transaction pour la période sélectionnée (${filters.period}). ${ledgerTransactions.length} transaction(s) existent en base (Période disponible : ${allTxDates.min || 'Inconnue'} au ${allTxDates.max || 'Inconnue'}).`
                    : `Aucune transaction ne correspond à vos filtres actuels sur un total de ${ledgerTransactions.length} enregistrement(s) (Période disponible : ${allTxDates.min || 'Inconnue'} au ${allTxDates.max || 'Inconnue'}).`
                  }
                </span>
              </div>
              <div className="flex items-center gap-2">
                {allTxDates.min && allTxDates.max && (
                  <button
                    onClick={() => setDateRange(allTxDates.min, allTxDates.max)}
                    className="px-3 py-1 bg-amber-500/30 hover:bg-amber-500/40 text-amber-100 border border-amber-500/50 rounded-lg font-semibold whitespace-nowrap transition cursor-pointer"
                  >
                    Afficher la période ({allTxDates.min} → {allTxDates.max})
                  </button>
                )}
                <button
                  onClick={handleResetFilters}
                  className="px-3 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 rounded-lg font-semibold whitespace-nowrap transition cursor-pointer"
                >
                  Réinitialiser les filtres
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="flex items-center justify-between bg-slate-900/60 p-1.5 rounded-2xl border border-slate-800 backdrop-blur-md">
        <div className="flex gap-2 flex-wrap">
          {allowedViews.includes('TRANSACTIONS') && (
            <button
              onClick={() => setCurrentView('TRANSACTIONS')}
              className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
                effectiveView === 'TRANSACTIONS'
                  ? 'bg-cyan-500/20 text-cyan-400 border border-cyan-500/40 shadow-sm shadow-cyan-950/40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
              }`}
              id="btn_view_transactions"
            >
              <Layers className="w-3.5 h-3.5" />
              {tText("Grand Livre & Écritures")}
            </button>
          )}
          {allowedViews.includes('FINANCIAL_STATEMENTS') && (
            <button
              onClick={() => setCurrentView('FINANCIAL_STATEMENTS')}
              className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
                effectiveView === 'FINANCIAL_STATEMENTS'
                  ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 shadow-sm shadow-emerald-950/40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
              }`}
              id="btn_view_financial_statements"
            >
              <TrendingUp className="w-3.5 h-3.5" />
              {tText("États Financiers & Ratios (Bilan / P&L)")}
            </button>
          )}
          {allowedViews.includes('BANK_RECONCILIATION') && (
            <button
              onClick={() => setCurrentView('BANK_RECONCILIATION')}
              className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
                effectiveView === 'BANK_RECONCILIATION'
                  ? 'bg-cyan-500/20 text-cyan-400 border border-cyan-500/40 shadow-sm shadow-cyan-950/40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
              }`}
              id="btn_view_bank_reconciliation"
            >
              <Building2 className="w-3.5 h-3.5" />
              {tText("Rapprochement Bancaire")}
            </button>
          )}
          {allowedViews.includes('CASH_MANAGEMENT') && (
            <button
              onClick={() => setCurrentView('CASH_MANAGEMENT')}
              className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
                effectiveView === 'CASH_MANAGEMENT'
                  ? 'bg-amber-500/20 text-amber-400 border border-amber-500/40 shadow-sm shadow-amber-950/40 ring-1 ring-amber-500/20'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
              }`}
              id="btn_view_cash_management"
              title={tText("Caisses & Coffres (également accessible via le menu latéral)")}
            >
              <Vault className="w-3.5 h-3.5 text-amber-400" />
              <span>{tText("Caisses & Coffres (Cash Management)")}</span>
            </button>
          )}
          {allowedViews.includes('REPORT_CENTER') && (
            <button
              onClick={() => setCurrentView('REPORT_CENTER')}
              className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
                effectiveView === 'REPORT_CENTER'
                  ? 'bg-gradient-to-r from-cyan-500/20 to-teal-500/20 text-cyan-400 border border-cyan-500/40 shadow-sm shadow-cyan-950/40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
              }`}
              id="btn_view_report_center"
            >
              <FileText className="w-3.5 h-3.5 text-cyan-400" />
              {tText("Centre des Rapports FINOPS")}
            </button>
          )}
        </div>
      </div>

      {effectiveView === 'REPORT_CENTER' && hasReportViewAccess ? (
        <ReportCenterConsole
          businessId={current_business_id}
          businessName={currentBusiness?.name || "Entreprise FINOPS"}
          currentRole={currentRole}
          currentBranchId={currentBranchId || undefined}
          transactions={ledgerTransactions}
          branches={branches.filter(b => b.business_id === current_business_id)}
          departments={departments}
          employees={employees.filter(e => e.business_id === current_business_id)}
        />
      ) : effectiveView === 'CASH_MANAGEMENT' && hasCashViewAccess ? (
        <CashConsole
          businessId={current_business_id}
          branchId={resolvedCashBranchId}
          currentUser={{
            id: authUser?.uid || auth.currentUser?.uid || "user_current",
            employeeId: currentEmployee?.id || undefined,
            name: authUser?.displayName || currentEmployee?.name || currentBusiness?.name || "Responsable Caisse",
            role: currentRole,
            email: authUser?.email || auth.currentUser?.email || currentEmployee?.email || undefined,
            branch_id: resolvedCashBranchId || undefined,
            authorizedBranchIds: authorizedBranchIdsFromProfile.length > 0 ? authorizedBranchIdsFromProfile : undefined
          }}
          employees={cashConsoleEmployees}
          branches={branches.filter((b) => b.business_id === current_business_id)}
          departments={departments}
        />
      ) : effectiveView === 'BANK_RECONCILIATION' && hasAccountingViewAccess ? (
        <BankReconciliationConsole
          businessId={current_business_id}
          ledgerTransactions={ledgerTransactions}
          currency={currentBusiness?.currency || "HTG"}
          currentRole={currentRole}
          branchId={currentBranchId}
        />
      ) : effectiveView === 'FINANCIAL_STATEMENTS' && hasAccountingViewAccess ? (
        <FinancialDashboard 
          transactions={filteredTransactions}
          allTransactions={ledgerTransactions}
          filters={filters}
          onFilterChange={setFilters}
          branches={branches.filter(b => b.business_id === current_business_id)}
          departments={departments}
          employees={employees.filter(e => e.business_id === current_business_id)}
          businessId={current_business_id}
          currency={currentBusiness?.currency || "HTG"}
        />
      ) : effectiveView === 'TRANSACTIONS' && hasAccountingViewAccess ? (
        <DoubleEntryTable 
          transactions={ledgerSummary.transactionsWithBalance}
          rawCount={ledgerTransactions.length}
          currentRole={currentRole}
          employees={employees}
          onViewDetails={(tx) => {}}
          onReverse={canReverseLedger ? handleReverseTransaction : undefined}
          onBatchReverse={canReverseLedger ? handleBatchReverseTransactions : undefined}
          onBatchDelete={canDeleteLedger ? handleBatchDeleteTransactions : undefined}
          canReverse={canReverseLedger}
          canDelete={canDeleteLedger}
          onResetFilters={handleResetFilters}
          onSeedDemoData={canImportLedgerCsv ? handleSeedDemoData : undefined}
          isSeeding={isSeeding}
          onOpenCreate={canWriteLedger ? () => setShowCreate(true) : undefined}
          selectedIds={selectedIds}
          onToggleSelection={handleToggleSelection}
          onToggleSelectAll={handleToggleSelectAll}
        />
      ) : null}
    </div>
  );
}
