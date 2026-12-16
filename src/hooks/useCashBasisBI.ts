/**
 * FINOPS ERP — Canonical useCashBasisBI Hook
 * Phase 4 SSOT React Hook for Cash Basis BI & Dual-Basis Reconciliation
 *
 * Consumes raw context data with strict fail-closed tenant/branch/department isolation,
 * dynamic period bounds (zero hardcoded dates), and pure useMemo computation (zero render setState).
 */

import { useMemo, useState } from 'react';
import { useBusinessContext } from '../contexts/BusinessContext';
import { CashBasisEngine } from '../domains/cash/engine/CashBasisEngine';
import { buildCashBasisViewModel } from '../domains/cash/viewmodel/cashViewModel.builder';
import type { CashBasisViewModel } from '../domains/cash/viewmodel/cashViewModel.types';
import { useAnalyticsFilters } from '../contexts/AnalyticsFilterContext';

export interface UseCashBasisBIFilters {
  startDate?: string;
  endDate?: string;
  currency?: string;
  branchId?: string;
  departmentId?: string;
  cashAccountId?: string;
}

export interface UseCashBasisBIResult {
  viewModel: CashBasisViewModel | null;
  isLoading: boolean;
  error: string | null;
  refetch: () => void;
}

function getDynamicCurrentMonthRange(): { startDate: string; endDate: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const start = new Date(Date.UTC(year, month, 1));
  const end = new Date(Date.UTC(year, month + 1, 0));
  return {
    startDate: start.toISOString().split('T')[0],
    endDate: end.toISOString().split('T')[0],
  };
}

/**
 * Pure fail-closed filter helper for Cash Basis records.
 * Untagged records (missing branchId/departmentId) are strictly excluded when a specific scope filter is active.
 */
export function filterCashBasisRecordsByScope<T extends Record<string, any>>(
  records: T[],
  branchId?: string,
  departmentId?: string
): T[] {
  return (records || []).filter((rec) => {
    if (branchId && branchId !== 'ALL') {
      const recBranch = rec.branchId || rec.branch_id || rec.cost_center_id;
      if (!recBranch || recBranch !== branchId) return false;
    }
    if (departmentId && departmentId !== 'ALL') {
      const recDept = rec.departmentId || rec.department_id;
      if (!recDept || recDept !== departmentId) return false;
    }
    return true;
  });
}

export function useCashBasisBI(overrideFilters?: UseCashBasisBIFilters): UseCashBasisBIResult {
  const {
    business,
    currentBusiness,
    ledgerTransactions = [],
    payrollRecords = [],
    payrollCycles = [],
    employees = [],
    departments = [],
    invoices = [],
    selectedCurrency,
  } = useBusinessContext() as any;

  let globalFilters: any = null;
  try {
    const ctx = useAnalyticsFilters();
    globalFilters = ctx?.filters || null;
  } catch {
    globalFilters = null;
  }

  const [refreshKey, setRefreshKey] = useState<number>(0);

  const businessId = business?.id || currentBusiness?.id || '';
  const currency = overrideFilters?.currency || selectedCurrency || 'HTG';
  const dynamicFallbackRange = useMemo(() => getDynamicCurrentMonthRange(), []);
  const startDate =
    overrideFilters?.startDate ||
    globalFilters?.dateRange?.startDate ||
    dynamicFallbackRange.startDate;
  const endDate =
    overrideFilters?.endDate ||
    globalFilters?.dateRange?.endDate ||
    dynamicFallbackRange.endDate;
  const branchId = overrideFilters?.branchId ?? globalFilters?.branchId ?? 'ALL';
  const departmentId = overrideFilters?.departmentId ?? globalFilters?.departmentId ?? 'ALL';
  const cashAccountId = overrideFilters?.cashAccountId;

  const { viewModel, error } = useMemo<{ viewModel: CashBasisViewModel | null; error: string | null }>(() => {
    if (!businessId || businessId === 'undefined' || businessId === 'null') {
      return {
        viewModel: null,
        error: "Identifiant d'entreprise manquant pour le calcul de trésorerie.",
      };
    }

    try {
      const filteredLedger = filterCashBasisRecordsByScope<any>(ledgerTransactions, branchId, departmentId);
      const filteredPayroll = filterCashBasisRecordsByScope<any>(payrollRecords, branchId, departmentId);
      const filteredInvoices = filterCashBasisRecordsByScope<any>(invoices, branchId, departmentId);

      const statement = CashBasisEngine.executePipeline(
        {
          invoices: filteredInvoices,
          payrollRecords: filteredPayroll,
          payrollCycles: payrollCycles || [],
          ledgerTransactions: filteredLedger,
        },
        {
          businessId,
          startDate,
          endDate,
          currency,
          cashAccountId,
        }
      );

      const deptNames: Record<string, string> = {};
      (departments || []).forEach((d: any) => {
        if (d?.id && d?.name) deptNames[d.id] = d.name;
      });

      const scopedEmployees = filterCashBasisRecordsByScope(employees, branchId, departmentId);
      const vm = buildCashBasisViewModel(statement, {
        employeeCount: scopedEmployees.length,
        departmentNames: deptNames,
      });

      return { viewModel: vm, error: null };
    } catch (err: any) {
      console.error('[useCashBasisBI] Error building Cash ViewModel:', err?.message || 'Unknown error');
      return {
        viewModel: null,
        error: err?.message || 'Erreur lors du calcul du modèle de trésorerie Mode Simple',
      };
    }
  }, [
    businessId,
    startDate,
    endDate,
    currency,
    branchId,
    departmentId,
    cashAccountId,
    ledgerTransactions,
    payrollRecords,
    payrollCycles,
    employees,
    departments,
    invoices,
    refreshKey,
  ]);

  return {
    viewModel,
    isLoading: false,
    error,
    refetch: () => setRefreshKey((k) => k + 1),
  };
}
