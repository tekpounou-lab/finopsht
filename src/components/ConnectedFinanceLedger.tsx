import React, { lazy, Suspense } from "react";
import { useBusinessContext } from "../contexts/BusinessContext";
import { useAuth } from "../hooks/useAuth";
import { 
  Business, 
  Branch, 
  Department, 
  Employee, 
  LedgerTransaction, 
  ForensicLog, 
  ERPEvent, 
  Role 
} from "../types";

import FinanceLedger from "../pages/FinanceLedger";

import { isBranchScopedTellerRole } from "../domains/rbac/operationalProfilePolicy";

interface ConnectedFinanceLedgerProps {
  currentRole?: Role;
  current_business_id?: string;
  currentBranchId?: string | null;
  branches?: Branch[];
  departments?: Department[];
  onAddTransaction?: (t: LedgerTransaction) => void;
  onAddForensicLog?: (log: ForensicLog) => void;
  onAddEvent?: (ev: ERPEvent) => void;
  currentBusiness?: Business;
  selectedMonth?: number | string;
  employees?: Employee[];
  ledgerTransactions?: LedgerTransaction[];
  initialView?: 'TRANSACTIONS' | 'FINANCIAL_STATEMENTS' | 'BANK_RECONCILIATION' | 'CASH_MANAGEMENT' | 'REPORT_CENTER';
}

export const ConnectedFinanceLedger: React.FC<ConnectedFinanceLedgerProps> = (props) => {
  const { role, dbEmployee, dbUser, identity } = useAuth();
  const { 
    business: liveBusiness, 
    branches: liveBranches = [], 
    departments: liveDepartments = [], 
    employees: liveEmployees = [], 
    ledgerTransactions: liveTransactions = [],
    ledgerError,
    retryLedgerTransactions
  } = useBusinessContext();
  
  const currentRole = props.currentRole || (role as Role) || "EMPLOYEE";
  const current_business_id = props.current_business_id || liveBusiness?.id || "BIZ_MAIN";
  const actorBranchId =
    (dbEmployee as any)?.branch_id ||
    (dbEmployee as any)?.branchId ||
    (dbUser as any)?.branch_id ||
    (dbUser as any)?.branchId ||
    (identity?.employee as any)?.branch_id ||
    (identity?.employee as any)?.branchId ||
    null;
  const currentBranchId =
    props.currentBranchId !== undefined
      ? props.currentBranchId
      : actorBranchId ?? (isBranchScopedTellerRole(currentRole) ? null : liveBranches[0]?.id || null);
  const currentBusiness = props.currentBusiness || liveBusiness || ({ id: current_business_id, name: liveBusiness?.name || "Entreprise" } as Business);
  const branches = props.branches || liveBranches || [];
  const departments = props.departments || liveDepartments || [];
  const selectedMonth = props.selectedMonth || new Date().getMonth() + 1;
  const employees = props.employees || liveEmployees || [];
  const ledgerTransactions = props.ledgerTransactions || liveTransactions || [];
  const onAddTransaction = props.onAddTransaction || (() => {});
  const onAddForensicLog = props.onAddForensicLog || (() => {});
  const onAddEvent = props.onAddEvent || (() => {});
  const initialView = props.initialView;

  return (
    <Suspense fallback={<div className="text-xs text-slate-500 italic p-4">Chargement du Grand Livre Financier...</div>}>
      {ledgerError && !props.ledgerTransactions && (
        <div
          role="alert"
          data-testid="ledger-read-error-banner"
          className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900 flex items-center justify-between gap-4"
        >
          <div>
            <p className="font-semibold">
              {ledgerError.category === "PERMISSION_DENIED"
                ? "Accès refusé au Grand Livre"
                : ledgerError.category === "UNAUTHENTICATED"
                  ? "Session expirée"
                  : "Erreur de chargement du Grand Livre"}
            </p>
            <p className="text-xs text-red-800 mt-0.5">{ledgerError.message}</p>
          </div>
          <button
            type="button"
            onClick={retryLedgerTransactions}
            className="shrink-0 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
          >
            Réessayer
          </button>
        </div>
      )}
      <FinanceLedger
        currentRole={currentRole}
        current_business_id={current_business_id}
        currentBranchId={currentBranchId}
        currentBusiness={currentBusiness}
        branches={branches}
        departments={departments}
        selectedMonth={selectedMonth}
        employees={employees}
        ledgerTransactions={ledgerTransactions}
        onAddTransaction={onAddTransaction}
        onAddForensicLog={onAddForensicLog}
        onAddEvent={onAddEvent}
        initialView={initialView}
      />
    </Suspense>
  );
};

export default ConnectedFinanceLedger;
