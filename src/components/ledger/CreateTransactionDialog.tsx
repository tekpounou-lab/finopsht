import React, { useState, useEffect, useMemo, useRef } from 'react';
import { X, Save, AlertTriangle, Sparkles, ArrowDownLeft, ArrowUpRight, MinusCircle, CheckCircle2, Layers, Lock, ShieldCheck, Wallet, Loader2, RefreshCw } from 'lucide-react';
import { z } from 'zod';
import { Branch, Department, Employee, LedgerTransaction } from '../../types';
import { TransactionTypeItem, OperationalProfile } from '../../types/transactionTypes';
import { CashierAllowedOperation, TillOperationalContext, UnifiedCashierTransactionResult } from '../../types/cashManagement';
import { TransactionTypeRepository } from '../../repositories/TransactionTypeRepository';
import { TransactionMappingEngine } from '../../services/cash/transactionMappingEngine';
import { TellerTransactionEngine } from '../../domains/cash/services/TellerTransactionEngine';
import { DEFAULT_CHART_OF_ACCOUNTS } from '../../services/AccountingEngine';
import { toast } from 'sonner';

const ACCOUNTING_EDIT_ROLES = new Set(['SUPER_ADMIN', 'OWNER', 'ADMIN', 'OWNER_ADMIN', 'MANAGER', 'ACCOUNTANT']);

interface CreateTransactionDialogProps {
  isOpen: boolean;
  onClose: () => void;
  branches: Branch[];
  departments: Department[];
  employees: Employee[];
  current_business_id: string;
  onSave?: (tx: Partial<LedgerTransaction>) => Promise<void>;
  currentRole?: string;
  currentOperationalProfile?: string | null;
  /** Unified modal mode: LEDGER (General Ledger) or CASHIER_TILL (Operational Cashier Workspace) */
  mode?: 'LEDGER' | 'CASHIER_TILL';
  /** Server-verified operational context loaded from GET /api/cash/tills/:tillId/operational-context */
  cashierContext?: TillOperationalContext | null;
  cashierContextLoading?: boolean;
  cashierContextError?: string | null;
  onRetryCashierContext?: () => void;
  onCashierTransactionSuccess?: (result: UnifiedCashierTransactionResult) => void;
}

const accountOptions = [
  ...Object.values(DEFAULT_CHART_OF_ACCOUNTS.ASSETS).map(id => ({ id, label: `Actif: ${id}` })),
  ...Object.values(DEFAULT_CHART_OF_ACCOUNTS.LIABILITIES).map(id => ({ id, label: `Passif: ${id}` })),
  ...Object.values(DEFAULT_CHART_OF_ACCOUNTS.EQUITY).map(id => ({ id, label: `Capitaux Propres: ${id}` })),
  ...Object.values(DEFAULT_CHART_OF_ACCOUNTS.REVENUE).map(id => ({ id, label: `Revenu: ${id}` })),
  ...Object.values(DEFAULT_CHART_OF_ACCOUNTS.EXPENSES).map(id => ({ id, label: `Dépense: ${id}` }))
];

const createTxSchema = (hasEmployees: boolean) => z.object({
  type: z.enum(['INCOME', 'EXPENSE', 'ADVANCE', 'TRANSFER', 'COMPENSATION']),
  description: z.string().min(3, "La description doit contenir au moins 3 caractères"),
  amount: z.number().positive("Le montant doit être supérieur à 0"),
  currency: z.enum(['HTG', 'USD']),
  branchId: z.string().min(1, "Succursale requise"),
  departmentId: z.string().optional(),
  employeeId: hasEmployees 
    ? z.string().min(1, "L'écriture doit être assignée à un collaborateur existant dans l'entreprise")
    : z.string().optional(),
  category: z.string().min(1, "Catégorie requise"),
  debit_account: z.string().min(1, "Compte de débit requis"),
  credit_account: z.string().min(1, "Compte de crédit requis"),
  transaction_type_code: z.string().min(1, "Type d'opération requis")
}).refine(data => data.debit_account !== data.credit_account, {
  message: "Le compte crédité et le compte débité doivent être différents",
  path: ["credit_account"]
});

export default function CreateTransactionDialog({
  isOpen,
  onClose,
  branches,
  departments,
  employees,
  current_business_id,
  onSave,
  currentRole = 'MANAGER',
  currentOperationalProfile,
  mode = 'LEDGER',
  cashierContext = null,
  cashierContextLoading = false,
  cashierContextError = null,
  onRetryCashierContext,
  onCashierTransactionSuccess
}: CreateTransactionDialogProps) {
  const isCashierMode = mode === 'CASHIER_TILL';
  const effectiveRoleUpper = String(cashierContext?.effectiveRole || currentRole || '').trim().toUpperCase();
  const canEditAccountingAccounts = !isCashierMode && ACCOUNTING_EDIT_ROLES.has(effectiveRoleUpper);

  const [transactionTypes, setTransactionTypes] = useState<TransactionTypeItem[]>([]);
  const [selectedTypeId, setSelectedTypeId] = useState<string>('');
  const [operationalProfile, setOperationalProfile] = useState<OperationalProfile | null>(() => {
    const resolved = TransactionMappingEngine.resolveOperationalProfile(currentRole, undefined, currentOperationalProfile);
    if (resolved) return resolved;
    return TransactionMappingEngine.canSwitchProfile(currentRole) ? 'vendeur' : null;
  });
  const [showAdvancedAccounting, setShowAdvancedAccounting] = useState(false);
  
  const [formData, setFormData] = useState({
    type: '' as 'INCOME' | 'EXPENSE' | 'ADVANCE' | 'TRANSFER' | 'COMPENSATION' | '',
    description: '',
    amount: '',
    currency: 'HTG' as 'HTG' | 'USD',
    branchId: '',
    departmentId: '',
    employeeId: '',
    category: '',
    debit_account: '',
    credit_account: '',
    transaction_type_code: '',
    customerName: '',
    businessReference: '',
    exchangeRate: ''
  });
  
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const attemptIdempotencyKeyRef = useRef<string | null>(null);

  const generateAttemptIdempotencyKey = (tillId: string, sessionId: string) =>
    `ttx_${tillId}_${sessionId}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  // Load available Transaction Types:
  // - In CASHIER_TILL mode: strictly derived from server-verified cashierContext.allowedOperations (zero extra client Firestore reads)
  // - In LEDGER mode: existing TransactionTypeRepository.listByBusiness
  useEffect(() => {
    if (!isOpen) return;
    if (isCashierMode) {
      if (!cashierContext) {
        setTransactionTypes([]);
        return;
      }
      const mappedFromServer: TransactionTypeItem[] = cashierContext.allowedOperations.map((op: CashierAllowedOperation) => ({
        id: op.id,
        business_id: cashierContext.businessId,
        code: op.code,
        name: op.name,
        category: op.category as any,
        behavior: op.behavior,
        currency: op.currency,
        allowedProfiles: ['teller'],
        isSystemDefault: false,
        isProtected: false,
        isActive: true,
        debit_account_code: op.resolvedDebitAccountCode,
        debit_account_name: op.resolvedDebitAccountName,
        credit_account_code: op.resolvedCreditAccountCode,
        credit_account_name: op.resolvedCreditAccountName,
        description: op.description || '',
        created_at: '',
        updated_at: ''
      }));
      setTransactionTypes(mappedFromServer);
      return;
    }

    if (!current_business_id) return;
    TransactionTypeRepository.listByBusiness(current_business_id)
      .then((types) => setTransactionTypes(types))
      .catch((err) => console.warn("[CreateTransactionDialog] Error loading transaction types:", err));
  }, [isOpen, isCashierMode, cashierContext, current_business_id]);

  // Synchronize initial operational profile with currentRole/cashierContext, reset form on open
  useEffect(() => {
    if (!isOpen) return;
    attemptIdempotencyKeyRef.current = null;
    setSubmitError(null);
    setShowAdvancedAccounting(false);

    if (isCashierMode) {
      setOperationalProfile(cashierContext?.operationalProfile || 'teller');
      setSelectedTypeId('');
      setFormData({
        type: '',
        description: '',
        amount: '',
        currency: cashierContext?.till?.currency || 'HTG',
        branchId: cashierContext?.till?.branchId || '',
        departmentId: cashierContext?.till?.departmentId || '',
        employeeId: cashierContext?.employeeId || cashierContext?.actorUid || '',
        category: '',
        debit_account: '',
        credit_account: '',
        transaction_type_code: '',
        customerName: '',
        businessReference: '',
        exchangeRate: ''
      });
      setErrors({});
      return;
    }

    const resolved = TransactionMappingEngine.resolveOperationalProfile(currentRole, undefined, currentOperationalProfile);
    const defaultProfile = resolved ?? (TransactionMappingEngine.canSwitchProfile(currentRole) ? 'vendeur' : null);
    setOperationalProfile(defaultProfile);
    setSelectedTypeId('');
    setFormData({
      type: '',
      description: '',
      amount: '',
      currency: 'HTG',
      branchId: '',
      departmentId: '',
      employeeId: '',
      category: '',
      debit_account: '',
      credit_account: '',
      transaction_type_code: '',
      customerName: '',
      businessReference: '',
      exchangeRate: ''
    });
    setErrors({});
  }, [isOpen, isCashierMode, cashierContext?.till?.id, cashierContext?.session?.id, currentRole, currentOperationalProfile]);

  // Filter transaction types strictly by active operational RH profile and RBAC role
  // (In CASHIER_TILL mode, operations are already server-filtered for the till + teller profile)
  const filteredTypes = useMemo(() => {
    if (isCashierMode) return transactionTypes;
    return TransactionMappingEngine.filterTypesByProfile(transactionTypes, operationalProfile, currentRole);
  }, [isCashierMode, transactionTypes, operationalProfile, currentRole]);

  const selectedCashierOp: CashierAllowedOperation | null = useMemo(() => {
    if (!isCashierMode || !cashierContext || !selectedTypeId) return null;
    return cashierContext.allowedOperations.find((o) => o.id === selectedTypeId) || null;
  }, [isCashierMode, cashierContext, selectedTypeId]);

  // Handle Profile Switch by authorized users
  const handleProfileSwitch = (targetProfile: OperationalProfile) => {
    if (!TransactionMappingEngine.isProfileSwitchAllowed(currentRole, targetProfile, currentOperationalProfile)) {
      toast.error(`Accès refusé : Votre rôle (${currentRole}) ne permet pas de basculer vers le profil ${targetProfile.toUpperCase()}.`);
      return;
    }

    setOperationalProfile(targetProfile);

    // If currently selected operation is not allowed for the new profile, clean it up
    if (selectedTypeId) {
      const currentOp = transactionTypes.find((t) => t.id === selectedTypeId);
      const check = TransactionMappingEngine.isOperationAllowedForProfile(currentOp, targetProfile, currentRole);
      if (!check.isAllowed) {
        setSelectedTypeId('');
        setFormData((prev) => ({
          ...prev,
          type: '',
          category: '',
          transaction_type_code: '',
          debit_account: '',
          credit_account: ''
        }));
        toast.info(`Profil basculé sur [${targetProfile.toUpperCase()}] : Sélectionnez une opération autorisée pour ce profil.`);
      }
    }
  };

  if (!isOpen) return null;

  // Handle choosing a pre-configured transaction type from catalog
  const handleSelectTransactionType = (typeId: string) => {
    attemptIdempotencyKeyRef.current = null;
    setSubmitError(null);
    setSelectedTypeId(typeId);
    if (!typeId) {
      setFormData((prev) => ({
        ...prev,
        type: '',
        category: '',
        transaction_type_code: '',
        debit_account: '',
        credit_account: ''
      }));
      return;
    }

    const found = transactionTypes.find((t) => t.id === typeId);
    if (!found) return;

    // Strict profile boundary validation
    const check = TransactionMappingEngine.isOperationAllowedForProfile(
      found,
      operationalProfile,
      isCashierMode ? cashierContext?.effectiveRole || currentRole : currentRole
    );
    if (!check.isAllowed) {
      toast.error(check.reason || "Cette opération n'est pas autorisée pour le profil actif.");
      setSelectedTypeId('');
      setFormData((prev) => ({
        ...prev,
        type: '',
        category: '',
        transaction_type_code: '',
        debit_account: '',
        credit_account: ''
      }));
      return;
    }

    const isIncome = found.behavior === 1 || found.category === 'Sales' || found.category === 'Services';
    const txType = isIncome ? 'INCOME' : found.behavior === -1 ? 'EXPENSE' : 'TRANSFER';

    setFormData((prev) => ({
      ...prev,
      type: txType,
      category: found.category,
      transaction_type_code: found.code,
      description: prev.description ? prev.description : found.name,
      currency: isCashierMode
        ? (cashierContext?.till?.currency || prev.currency || 'HTG')
        : ((found.currency === 'ALL' ? prev.currency || 'HTG' : found.currency) as 'HTG' | 'USD'),
      debit_account: found.debit_account_code,
      credit_account: found.credit_account_code
    }));
    setErrors({});
  };

  // Live cash flow direction calculation based strictly on resolved accounts
  const hasAccounts = Boolean(formData.debit_account && formData.credit_account);
  const flowInfo = isCashierMode && selectedCashierOp
    ? {
        behavior: selectedCashierOp.behavior,
        label:
          selectedCashierOp.behavior === 1
            ? 'Entrée en caisse (+1)'
            : selectedCashierOp.behavior === -1
            ? 'Sortie de caisse (-1)'
            : 'Mouvement neutre (0)'
      }
    : hasAccounts
    ? TransactionMappingEngine.calculateFlowBehavior(formData.debit_account, formData.credit_account)
    : { behavior: 0 as const, label: "En attente de sélection d'une opération" };

  // Sales & Services rule validation (in CASHIER_TILL mode, server already validated catalog & mapping)
  const ruleValidation = isCashierMode
    ? selectedCashierOp && cashierContext?.canCreateTransaction
      ? { isValid: true, error: undefined }
      : {
          isValid: false,
          error: cashierContext?.blockReason || "Sélectionnez une opération métier autorisée ci-dessus"
        }
    : hasAccounts
    ? TransactionMappingEngine.validateSalesAndServicesRule(
        formData.category,
        formData.debit_account,
        formData.credit_account
      )
    : { isValid: false, error: "Sélectionnez une opération métier ci-dessus" };

  const parsedAmountNum = Number.parseFloat(formData.amount);
  const parsedAmountCents = Number.isFinite(parsedAmountNum) && parsedAmountNum > 0 ? Math.round(parsedAmountNum * 100) : 0;
  const isCashierInsufficientBalance =
    isCashierMode &&
    Boolean(cashierContext) &&
    selectedCashierOp?.behavior === -1 &&
    parsedAmountCents > (cashierContext?.till?.availableBalanceCents ?? 0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setErrors({});
    setSubmitError(null);

    if (!selectedTypeId || !formData.transaction_type_code) {
      setErrors({ transaction_type: "Veuillez obligatoirement sélectionner une opération métier autorisée." });
      toast.error("Veuillez sélectionner une opération métier autorisée pour ce profil RH.");
      return;
    }

    // --- UNIFIED CASHIER TILL EXECUTION PATH (Authoritative Server Engine) ---
    if (isCashierMode) {
      if (!cashierContext || !cashierContext.canCreateTransaction || !cashierContext.session) {
        const msg =
          cashierContext?.blockReason ||
          "Contexte opérationnel non autorisé ou session de caisse fermée.";
        setSubmitError(msg);
        toast.error(msg);
        return;
      }

      const fieldErrors: Record<string, string> = {};
      const cleanDesc = formData.description.trim();
      if (cleanDesc.length < 3) {
        fieldErrors.description = "La description doit contenir au moins 3 caractères.";
      }
      if (!Number.isFinite(parsedAmountNum) || parsedAmountNum <= 0 || parsedAmountCents <= 0) {
        fieldErrors.amount = "Le montant doit être strictement supérieur à 0.";
      }
      if (isCashierInsufficientBalance) {
        fieldErrors.amount = `Solde disponible insuffisant (${(cashierContext.till.availableBalanceCents / 100).toLocaleString('fr-FR', { minimumFractionDigits: 2 })} ${cashierContext.till.currency} disponible).`;
      }

      let parsedRate: number | undefined;
      if (selectedCashierOp?.requiresExchangeRate && formData.exchangeRate.trim()) {
        const r = Number(formData.exchangeRate);
        if (!Number.isFinite(r) || r <= 0) {
          fieldErrors.exchangeRate = "Le taux de change doit être strictement positif.";
        } else {
          parsedRate = r;
        }
      }

      if (Object.keys(fieldErrors).length > 0) {
        setErrors(fieldErrors);
        return;
      }

      if (!attemptIdempotencyKeyRef.current) {
        attemptIdempotencyKeyRef.current = generateAttemptIdempotencyKey(
          cashierContext.till.id,
          cashierContext.session.id
        );
      }

      setLoading(true);
      try {
        const result = await TellerTransactionEngine.postUnifiedCashierTransaction({
          businessId: cashierContext.businessId,
          branchId: cashierContext.till.branchId,
          tillId: cashierContext.till.id,
          sessionId: cashierContext.session.id,
          transactionTypeId: selectedTypeId,
          transactionTypeCode: formData.transaction_type_code,
          amountCents: parsedAmountCents,
          currency: cashierContext.till.currency,
          description: cleanDesc,
          businessReference: formData.businessReference.trim() || undefined,
          departmentId: formData.departmentId || cashierContext.till.departmentId || undefined,
          customerName: formData.customerName.trim() || undefined,
          exchangeRate: parsedRate,
          idempotencyKey: attemptIdempotencyKeyRef.current
        });

        attemptIdempotencyKeyRef.current = null;
        toast.success(
          result.replayed
            ? `Transaction déjà enregistrée (idempotence) — Solde caisse: ${(result.newBalanceCents / 100).toLocaleString('fr-FR', { minimumFractionDigits: 2 })} ${cashierContext.till.currency}`
            : `Transaction enregistrée et imputée au Grand Livre — Nouveau solde: ${(result.newBalanceCents / 100).toLocaleString('fr-FR', { minimumFractionDigits: 2 })} ${cashierContext.till.currency}`
        );
        onCashierTransactionSuccess?.(result);
        onClose();
      } catch (err: any) {
        const msg = err?.message || "Impossible d'enregistrer l'opération sur la caisse.";
        setSubmitError(msg);
        toast.error(msg);
      } finally {
        setLoading(false);
      }
      return;
    }

    // --- GENERAL LEDGER EXECUTION PATH (Existing behavior preserved 100%) ---
    const selectedOp = transactionTypes.find((t) => t.id === selectedTypeId);
    const profileCheck = TransactionMappingEngine.isOperationAllowedForProfile(selectedOp, operationalProfile, currentRole);
    if (!profileCheck.isAllowed) {
      setErrors({ transaction_type: profileCheck.reason || "Opération non autorisée" });
      toast.error(profileCheck.reason || "Opération non autorisée pour ce profil RH.");
      return;
    }

    if (!ruleValidation.isValid) {
      setErrors({ credit_account: ruleValidation.error || "Règle comptable non conforme" });
      toast.error(ruleValidation.error);
      return;
    }

    try {
      const schema = createTxSchema(employees.length > 0);
      const parsed = schema.parse({
        ...formData,
        amount: parseFloat(formData.amount) || 0,
      });

      let selectedEmp = employees.find(e => e.id === parsed.employeeId);
      if (employees.length > 0 && !selectedEmp) {
        setErrors({ employeeId: "L'employé sélectionné n'existe pas dans l'entreprise." });
        return;
      }

      const empName = selectedEmp?.name || undefined;
      const empDept = selectedEmp?.departmentId || (selectedEmp as any)?.department_id;
      const targetDeptId = parsed.departmentId || empDept || "operations";
      const empBranch = selectedEmp?.branchId || (selectedEmp as any)?.branch_id;
      const targetBranchId = parsed.branchId || empBranch || "main";

      // Dynamic cash account resolution (Class 11xx substitution for HTG/USD)
      const resolvedAccounts = TransactionMappingEngine.resolveDynamicCashAccounts({
        debitAccountCode: parsed.debit_account,
        creditAccountCode: parsed.credit_account,
        tillCurrency: parsed.currency as 'HTG' | 'USD'
      });

      if (!onSave) {
        throw new Error("Gestionnaire d'enregistrement non configuré.");
      }

      setLoading(true);
      await onSave({
        ...parsed,
        debit_account: resolvedAccounts.debitAccountCode,
        credit_account: resolvedAccounts.creditAccountCode,
        transaction_type_code: formData.transaction_type_code || undefined,
        branchId: targetBranchId,
        branch_id: targetBranchId,
        departmentId: targetDeptId,
        department_id: targetDeptId,
        cost_center_id: targetBranchId,
        costCenterId: targetBranchId,
        employeeId: selectedEmp?.id || parsed.employeeId || undefined,
        employee_id: selectedEmp?.id || parsed.employeeId || undefined,
        employeeName: empName,
        employee_name: empName,
        amount: parsed.amount,
        amount_cents: Math.round(parsed.amount * 100),
        debit: parsed.amount,
        credit: parsed.amount,
        debit_cents: Math.round(parsed.amount * 100),
        credit_cents: Math.round(parsed.amount * 100),
        business_id: current_business_id,
        businessId: current_business_id,
        date: new Date().toISOString(),
        currency: parsed.currency as 'HTG' | 'USD',
        status: 'POSTED',
        source: 'MANUAL',
        isImmutable: true
      });
      setLoading(false);
      onClose();
    } catch (err: any) {
      setLoading(false);
      if (err && err.errors) {
        const fieldErrors: Record<string, string> = {};
        err.errors.forEach((e: any) => {
          if (e.path[0]) fieldErrors[e.path[0].toString()] = e.message;
        });
        setErrors(fieldErrors);
      } else if (err?.message) {
        setSubmitError(err.message);
      }
    }
  };

  const filteredDepts = departments.filter(d => !formData.branchId || true);
  const resolvedBranchName = useMemo(() => {
    const targetBranchId = isCashierMode ? cashierContext?.till?.branchId : formData.branchId;
    if (!targetBranchId) return 'Succursale non définie';
    return branches.find((b) => b.id === targetBranchId)?.name || targetBranchId;
  }, [isCashierMode, cashierContext?.till?.branchId, formData.branchId, branches]);

  const isCashierFormBlocked =
    isCashierMode &&
    (cashierContextLoading || Boolean(cashierContextError) || !cashierContext || !cashierContext.canCreateTransaction);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/90 backdrop-blur-md">
      <div className="bg-slate-900 border border-slate-800 rounded-3xl w-full max-w-2xl shadow-[0_32px_64px_-12px_rgba(0,0,0,0.8)] overflow-hidden flex flex-col max-h-[92vh] my-auto">
        <div className="flex justify-between items-center px-6 py-5 border-b border-slate-800 bg-slate-950/60">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-cyan-500/10 rounded-xl border border-cyan-500/20 text-cyan-400">
              {isCashierMode ? <Wallet className="w-5 h-5" /> : <Layers className="w-5 h-5" />}
            </div>
            <div>
              <h3 className="font-black text-slate-100 text-sm tracking-wide">
                {isCashierMode
                  ? `Guichet Opérationnel — ${cashierContext?.till?.name || 'Nouvelle Transaction Caisse'}`
                  : 'Guichet Opérationnel — Nouvelle Transaction'}
              </h3>
              <p className="text-[11px] text-slate-400 font-light">
                {isCashierMode
                  ? 'Moteur transactionnel unifié • Imputation automatique Grand Livre & Caisse verrouillée serveur.'
                  : 'Mappage automatique Débit/Crédit guidé par la fiche de type de transaction.'}
              </p>
            </div>
          </div>
          <button 
            type="button"
            onClick={onClose} 
            className="p-2 rounded-xl bg-slate-800 text-slate-400 hover:text-slate-100 hover:bg-slate-700 transition active:scale-95 border border-slate-700 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        
        <form onSubmit={handleSubmit} className="p-6 flex-1 overflow-y-auto space-y-5 font-sans text-xs text-slate-300">
          
          {/* Server-Verified Operational Cashier Context Header */}
          {isCashierMode && (
            <div className="space-y-3">
              {cashierContextLoading ? (
                <div className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 flex items-center gap-3 text-slate-300">
                  <Loader2 className="w-4 h-4 animate-spin text-cyan-400 shrink-0" />
                  <span>Vérification sécurisée du contexte caisse, session active et catalogue autorisé...</span>
                </div>
              ) : cashierContextError ? (
                <div className="p-4 rounded-2xl bg-rose-950/30 border border-rose-500/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-2.5 text-rose-200">
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-bold text-rose-300">Contexte opérationnel indisponible</p>
                      <p className="text-[11px] text-rose-200/80">{cashierContextError}</p>
                    </div>
                  </div>
                  {onRetryCashierContext && (
                    <button
                      type="button"
                      onClick={onRetryCashierContext}
                      className="px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-500/40 font-semibold flex items-center gap-1.5 shrink-0 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> Réessayer
                    </button>
                  )}
                </div>
              ) : cashierContext ? (
                <>
                  <div className="p-4 rounded-2xl bg-slate-950/90 border border-cyan-500/25 grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div>
                      <p className="text-[9px] uppercase font-bold text-slate-500 tracking-wider">Caisse Active</p>
                      <p className="font-bold text-slate-100 truncate">{cashierContext.till.name}</p>
                      <p className="text-[10px] font-mono text-cyan-400">
                        {cashierContext.till.currency} • Compte {cashierContext.till.linkedAccountCode}
                      </p>
                    </div>
                    <div>
                      <p className="text-[9px] uppercase font-bold text-slate-500 tracking-wider">Solde Disponible</p>
                      <p className="font-mono font-black text-emerald-400">
                        {(cashierContext.till.availableBalanceCents / 100).toLocaleString('fr-FR', { minimumFractionDigits: 2 })} {cashierContext.till.currency}
                      </p>
                      {cashierContext.till.pendingReservedCents > 0 && (
                        <p className="text-[10px] text-amber-400 font-mono">
                          Réservé: {(cashierContext.till.pendingReservedCents / 100).toLocaleString('fr-FR', { minimumFractionDigits: 2 })}
                        </p>
                      )}
                    </div>
                    <div>
                      <p className="text-[9px] uppercase font-bold text-slate-500 tracking-wider">Session Caisse</p>
                      <p className={`font-bold ${cashierContext.session?.status === 'ACTIVE' ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {cashierContext.session?.status === 'ACTIVE' ? 'OUVERTE (ACTIVE)' : 'FERMÉE / INACTIVE'}
                      </p>
                      <p className="text-[10px] text-slate-400 font-mono truncate">
                        {cashierContext.session?.businessDate || cashierContext.businessDate}
                      </p>
                    </div>
                    <div>
                      <p className="text-[9px] uppercase font-bold text-slate-500 tracking-wider">Opérateur & Profil</p>
                      <p className="font-bold text-slate-100 truncate">{cashierContext.employeeName}</p>
                      <p className="text-[10px] font-mono text-cyan-300 flex items-center gap-1">
                        <ShieldCheck className="w-3 h-3 shrink-0" /> {cashierContext.effectiveRole} / {(cashierContext.operationalProfile || 'N/A').toUpperCase()}
                      </p>
                    </div>
                  </div>

                  {!cashierContext.canCreateTransaction && (
                    <div className="p-3.5 rounded-xl bg-amber-950/40 border border-amber-500/40 flex items-start gap-2.5 text-amber-200">
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-bold text-amber-300">Saisie bloquée sur cette caisse</p>
                        <p className="text-[11px] text-amber-200/90 mt-0.5">{cashierContext.blockReason}</p>
                      </div>
                    </div>
                  )}
                </>
              ) : null}
            </div>
          )}

          {submitError && (
            <div className="p-3.5 rounded-xl bg-rose-950/40 border border-rose-500/40 flex items-start gap-2.5 text-rose-200">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <div className="text-[11px]">
                <p className="font-bold text-rose-300">Transaction refusée</p>
                <p>{submitError}</p>
              </div>
            </div>
          )}

          {/* Step 1: Select Operational Profile & Transaction Type from Catalog */}
          <div className="bg-slate-950/80 p-4 rounded-2xl border border-slate-800/80 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <label className="text-[10px] uppercase font-extrabold text-cyan-400 tracking-wider flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
                1. Sélectionner l'Opération Métier (Type de Transaction)
              </label>

              {/* Profile Switcher (Hidden/Locked in CASHIER_TILL mode) */}
              {isCashierMode ? (
                <div className="flex items-center gap-1.5 bg-slate-900 px-2.5 py-1 rounded-lg border border-cyan-500/30 text-[10px] text-cyan-300 font-mono">
                  <Lock className="w-3 h-3 text-cyan-400" />
                  <span>Profil RH: {(cashierContext?.operationalProfile || 'TELLER').toUpperCase()} (Verrouillé)</span>
                </div>
              ) : (
                <div className="flex items-center gap-1.5 bg-slate-900 p-1 rounded-lg border border-slate-800 text-[10px]">
                  <span className="text-slate-500 font-medium px-1">Profil RH:</span>
                  {(['vendeur', 'polyvalent', 'teller'] as OperationalProfile[]).map((p) => {
                    const isAllowed = TransactionMappingEngine.isProfileSwitchAllowed(currentRole, p, currentOperationalProfile);
                    const isSelected = operationalProfile === p;
                    return (
                      <button
                        key={p}
                        type="button"
                        disabled={!isAllowed}
                        onClick={() => handleProfileSwitch(p)}
                        title={!isAllowed ? `Accès restreint au profil ${p.toUpperCase()} pour votre rôle` : `Basculer sur le profil ${p.toUpperCase()}`}
                        className={`px-2 py-0.5 rounded font-mono uppercase transition flex items-center gap-1 ${
                          isSelected
                            ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 font-bold"
                            : isAllowed
                            ? "text-slate-400 hover:text-slate-200 cursor-pointer"
                            : "text-slate-600 opacity-40 cursor-not-allowed"
                        }`}
                      >
                        {!isAllowed && <Lock className="w-2.5 h-2.5" />}
                        {p}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <select
              value={selectedTypeId}
              disabled={isCashierFormBlocked}
              onChange={(e) => handleSelectTransactionType(e.target.value)}
              className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-100 font-medium focus:border-cyan-500 focus:outline-none disabled:opacity-50"
            >
              <option value="">
                {filteredTypes.length > 0 
                  ? `-- Sélectionner une opération autorisée (${(operationalProfile || 'RBAC').toUpperCase()} • ${filteredTypes.length} disponibles) --`
                  : `-- Aucune opération disponible pour le profil ${(operationalProfile || 'NON_ASSIGNE').toUpperCase()} --`
                }
              </option>
              {filteredTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  [{t.code}] {t.name} — ({t.category})
                </option>
              ))}
            </select>
            {errors.transaction_type && (
              <span className="text-[10px] text-rose-400 font-semibold block">{errors.transaction_type}</span>
            )}
          </div>

          {/* Cash Flow Direction Indicator */}
          <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              {hasAccounts && flowInfo.behavior === 1 && (
                <div className="p-1.5 rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                  <ArrowDownLeft className="w-4 h-4" />
                </div>
              )}
              {hasAccounts && flowInfo.behavior === -1 && (
                <div className="p-1.5 rounded-lg bg-amber-500/10 text-amber-400 border border-amber-500/20">
                  <ArrowUpRight className="w-4 h-4" />
                </div>
              )}
              {(!hasAccounts || flowInfo.behavior === 0) && (
                <div className="p-1.5 rounded-lg bg-slate-800 text-slate-400 border border-slate-700">
                  <MinusCircle className="w-4 h-4" />
                </div>
              )}
              <div>
                <p className="text-xs font-bold text-slate-200">{flowInfo.label}</p>
                <p className="text-[10px] text-slate-400">
                  {formData.category 
                    ? `${formData.category} • Mouvement de trésorerie géré automatiquement en arrière-plan.`
                    : "Sélectionnez une opération métier pour configurer le flux de caisse."}
                </p>
              </div>
            </div>
            {hasAccounts && ruleValidation.isValid ? (
              <span className="text-[10px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full flex items-center gap-1 shrink-0">
                <CheckCircle2 className="w-3 h-3" /> Imputation Automatique
              </span>
            ) : hasAccounts ? (
              <span className="text-[10px] font-bold text-rose-400 bg-rose-500/10 border border-rose-500/20 px-2 py-0.5 rounded-full flex items-center gap-1 shrink-0">
                <AlertTriangle className="w-3 h-3" /> Invalide
              </span>
            ) : (
              <span className="text-[10px] font-medium text-slate-400 bg-slate-800/60 border border-slate-700 px-2 py-0.5 rounded-full flex items-center gap-1 shrink-0">
                Sélection requise
              </span>
            )}
          </div>

          {/* Step 2: Form Details (Driven automatically by chosen operation) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400 flex items-center justify-between">
                <span>Nature de Transaction</span>
                <span className="text-[9px] text-cyan-400 font-normal">Auto-imputée</span>
              </label>
              <select 
                value={formData.type}
                disabled={isCashierMode || Boolean(selectedTypeId)}
                onChange={e => setFormData({ ...formData, type: e.target.value as any })}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:border-cyan-500 outline-none disabled:opacity-80 disabled:bg-slate-950/40"
              >
                <option value="">-- En attente d'opération --</option>
                <option value="INCOME">Revenu / Encaissement (INCOME)</option>
                <option value="EXPENSE">Dépense / Décaissement (EXPENSE)</option>
                <option value="ADVANCE">Avance (ADVANCE)</option>
                <option value="TRANSFER">Transfert (TRANSFER)</option>
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400 flex items-center justify-between">
                <span>Catégorie Métier</span>
                <span className="text-[9px] text-cyan-400 font-normal">Fiche profil</span>
              </label>
              <input 
                type="text" 
                readOnly={isCashierMode || Boolean(selectedTypeId)}
                value={formData.category}
                onChange={e => setFormData({ ...formData, category: e.target.value })}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:border-cyan-500 outline-none read-only:opacity-80"
                placeholder="Sélectionnez une opération métier..."
              />
              {errors.category && <span className="text-[10px] text-rose-400">{errors.category}</span>}
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[10px] uppercase font-bold text-slate-400">Libellé / Description *</label>
            <input 
              type="text" 
              required
              disabled={isCashierFormBlocked}
              value={formData.description}
              onChange={e => setFormData({ ...formData, description: e.target.value })}
              placeholder="Ex. Dépôt client au guichet ou paiement transfert"
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:border-cyan-500 outline-none disabled:opacity-50"
            />
            {errors.description && <span className="text-[10px] text-rose-400">{errors.description}</span>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">Montant *</label>
              <input 
                type="number" 
                step="0.01"
                min="0.01"
                required
                disabled={isCashierFormBlocked}
                value={formData.amount}
                onChange={e => {
                  attemptIdempotencyKeyRef.current = null;
                  setFormData({ ...formData, amount: e.target.value });
                }}
                placeholder="0.00"
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 font-mono text-xs text-emerald-400 font-bold focus:border-cyan-500 outline-none disabled:opacity-50"
              />
              {errors.amount && <span className="text-[10px] text-rose-400">{errors.amount}</span>}
              {isCashierInsufficientBalance && !errors.amount && (
                <span className="text-[10px] text-rose-400 font-semibold block">
                  Solde disponible insuffisant pour ce décaissement.
                </span>
              )}
            </div>
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400 flex items-center justify-between">
                <span>Devise Caisse</span>
                {isCashierMode && <span className="text-[9px] text-cyan-400 font-mono">Mono-devise verrouillée</span>}
              </label>
              {isCashierMode ? (
                <div className="w-full bg-slate-950/60 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 font-mono font-bold flex items-center justify-between">
                  <span>{cashierContext?.till?.currency || formData.currency}</span>
                  <Lock className="w-3.5 h-3.5 text-slate-500" />
                </div>
              ) : (
                <select 
                  value={formData.currency}
                  onChange={e => setFormData({ ...formData, currency: e.target.value as 'HTG' | 'USD' })}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:border-cyan-500 outline-none"
                >
                  <option value="HTG">HTG (Monnaie Nationale)</option>
                  <option value="USD">USD (Devise Étrangère)</option>
                </select>
              )}
            </div>
          </div>

          {/* Cashier-specific optional client/reference/FX fields */}
          {isCashierMode && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Client / Contrepartie (Optionnel)</label>
                <input
                  type="text"
                  disabled={isCashierFormBlocked}
                  value={formData.customerName}
                  onChange={e => setFormData({ ...formData, customerName: e.target.value })}
                  placeholder="Nom du client ou tiers..."
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:border-cyan-500 outline-none disabled:opacity-50"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Référence Pièce / Reçu (Optionnel)</label>
                <input
                  type="text"
                  disabled={isCashierFormBlocked}
                  value={formData.businessReference}
                  onChange={e => setFormData({ ...formData, businessReference: e.target.value })}
                  placeholder="Ex. REC-2026-0042"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 font-mono text-xs text-slate-100 focus:border-cyan-500 outline-none disabled:opacity-50"
                />
              </div>
              {selectedCashierOp?.requiresExchangeRate && (
                <div className="space-y-1 sm:col-span-2">
                  <label className="text-[10px] uppercase font-bold text-amber-400">Taux de Change Appliqué (Grille autorisée)</label>
                  <input
                    type="number"
                    step="0.0001"
                    min="0.0001"
                    disabled={isCashierFormBlocked}
                    value={formData.exchangeRate}
                    onChange={e => setFormData({ ...formData, exchangeRate: e.target.value })}
                    placeholder="Ex. 131.50"
                    className="w-full bg-slate-950 border border-amber-500/30 rounded-xl px-3 py-2 font-mono text-xs text-amber-300 focus:border-amber-400 outline-none disabled:opacity-50"
                  />
                  {errors.exchangeRate && <span className="text-[10px] text-rose-400">{errors.exchangeRate}</span>}
                </div>
              )}
            </div>
          )}

          {/* Accounting Mapping Section:
              - CASHIER_TILL mode: READ-ONLY preview ONLY (zero account editing allowed)
              - LEDGER mode: editable ONLY for authorized accounting/executive roles */}
          {isCashierMode ? (
            hasAccounts && (
              <div className="p-3.5 rounded-2xl bg-slate-950/70 border border-slate-800/80 space-y-2">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="uppercase font-bold text-slate-400 flex items-center gap-1.5">
                    <Lock className="w-3 h-3 text-cyan-400" />
                    Imputation Comptable Automatique (Lecture seule)
                  </span>
                  <span className="text-cyan-400 font-mono">Partie double vérifiée serveur</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11px]">
                  <div className="bg-slate-900/90 border border-emerald-500/20 rounded-xl px-3 py-2">
                    <span className="text-[9px] uppercase font-bold text-emerald-400 block">Débit</span>
                    <span className="font-mono font-bold text-slate-100">{formData.debit_account}</span>
                    {selectedCashierOp?.resolvedDebitAccountName && (
                      <span className="text-[10px] text-slate-400 block truncate">{selectedCashierOp.resolvedDebitAccountName}</span>
                    )}
                  </div>
                  <div className="bg-slate-900/90 border border-cyan-500/20 rounded-xl px-3 py-2">
                    <span className="text-[9px] uppercase font-bold text-cyan-400 block">Crédit</span>
                    <span className="font-mono font-bold text-slate-100">{formData.credit_account}</span>
                    {selectedCashierOp?.resolvedCreditAccountName && (
                      <span className="text-[10px] text-slate-400 block truncate">{selectedCashierOp.resolvedCreditAccountName}</span>
                    )}
                  </div>
                </div>
              </div>
            )
          ) : canEditAccountingAccounts ? (
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowAdvancedAccounting(!showAdvancedAccounting)}
                className="text-[11px] text-slate-400 hover:text-cyan-400 font-medium flex items-center gap-1.5 transition cursor-pointer"
              >
                <span>{showAdvancedAccounting ? "▲ Masquer la configuration comptable" : "▼ Configuration comptable avancée (Arrière-plan)"}</span>
              </button>

              {showAdvancedAccounting && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-slate-950/80 p-3.5 rounded-2xl border border-slate-800/80 mt-2.5 animate-fadeIn">
                  <div className="space-y-1">
                    <label className="text-[10px] uppercase font-bold text-emerald-400">Compte Débité (Code)</label>
                    <input
                      type="text"
                      required
                      value={formData.debit_account}
                      onChange={e => setFormData({ ...formData, debit_account: e.target.value })}
                      className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5 font-mono text-xs text-slate-100"
                    />
                    {errors.debit_account && <span className="text-[10px] font-bold text-rose-400">{errors.debit_account}</span>}
                  </div>
                  <div className="space-y-1">
                    <label className="text-[10px] uppercase font-bold text-cyan-400">Compte Crédité (Code)</label>
                    <input
                      type="text"
                      required
                      value={formData.credit_account}
                      onChange={e => setFormData({ ...formData, credit_account: e.target.value })}
                      className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5 font-mono text-xs text-slate-100"
                    />
                    {errors.credit_account && <span className="text-[10px] font-bold text-rose-400">{errors.credit_account}</span>}
                  </div>
                </div>
              )}
            </div>
          ) : null}

          {/* Branch & Employee Assignment (Read-only locked context in CASHIER_TILL mode) */}
          {isCashierMode ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Succursale d'Exécution (Verrouillée)</label>
                <div className="w-full bg-slate-950/60 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-300 flex items-center justify-between">
                  <span className="truncate">{resolvedBranchName}</span>
                  <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                </div>
              </div>
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Caissier Responsable (Verrouillé)</label>
                <div className="w-full bg-slate-950/60 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-300 flex items-center justify-between">
                  <span className="truncate">{cashierContext?.employeeName || 'Opérateur connecté'}</span>
                  <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Succursale d'Exécution *</label>
                <select 
                  value={formData.branchId}
                  onChange={e => setFormData({ ...formData, branchId: e.target.value, departmentId: '', employeeId: '' })}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:border-cyan-500 outline-none"
                >
                  <option value="">Sélectionner la succursale...</option>
                  {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                {errors.branchId && <span className="text-[10px] text-rose-400">{errors.branchId}</span>}
              </div>
              
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-[10px] uppercase font-bold text-slate-400">Département (Analytique)</label>
                  <select 
                    value={formData.departmentId}
                    onChange={e => setFormData({ ...formData, departmentId: e.target.value })}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:border-cyan-500 outline-none"
                  >
                    <option value="">Tous Départements</option>
                    {filteredDepts.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[10px] uppercase font-bold text-slate-400 flex items-center justify-between">
                    <span>Collaborateur / Utilisateur Responsable *</span>
                    <span className="text-[9px] text-cyan-400 font-semibold">Requis (Actif Entreprise)</span>
                  </label>
                  <select 
                    value={formData.employeeId}
                    required
                    onChange={e => {
                      const empId = e.target.value;
                      const emp = employees.find(x => x.id === empId);
                      if (emp) {
                        setFormData({ 
                          ...formData, 
                          employeeId: empId,
                          branchId: emp.branchId || (emp as any).branch_id || formData.branchId,
                          departmentId: formData.departmentId || emp.departmentId || (emp as any).department_id || ""
                        });
                      } else {
                        setFormData({ ...formData, employeeId: empId });
                      }
                    }}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:border-cyan-500 outline-none"
                  >
                    <option value="">-- Sélectionner un utilisateur de l'entreprise --</option>
                    {employees.map(e => {
                      const dept = departments.find(d => d.id === e.departmentId || d.id === (e as any).department_id)?.name || 'Sans Dépt';
                      const br = branches.find(b => b.id === e.branchId || b.id === (e as any).branch_id)?.name || 'Sans Succ';
                      return (
                        <option key={e.id} value={e.id}>
                          {e.name} — {e.position || 'Collaborateur'} ({dept} / {br})
                        </option>
                      );
                    })}
                  </select>
                  {errors.employeeId && <span className="text-[10px] font-bold text-rose-400">{errors.employeeId}</span>}
                </div>
              </div>
            </>
          )}

        </form>

        <div className="p-4 border-t border-slate-800 bg-slate-950/80 flex items-center justify-between">
          <div className="text-[10px] text-slate-500 font-mono">
            {formData.transaction_type_code ? `Code Type: ${formData.transaction_type_code}` : isCashierMode ? 'Catalogue serveur' : 'Saisie directe'}
          </div>
          <div className="flex gap-3">
            <button 
              type="button" 
              onClick={onClose} 
              className="px-4 py-2 text-xs font-semibold rounded-xl text-slate-400 hover:text-slate-200 bg-slate-800 transition cursor-pointer"
            >
              Annuler
            </button>
            <button 
              type="button"
              onClick={handleSubmit}
              disabled={loading || !ruleValidation.isValid || isCashierFormBlocked || isCashierInsufficientBalance}
              className="flex items-center gap-2 bg-gradient-to-r from-cyan-500 to-teal-500 hover:from-cyan-400 hover:to-teal-400 text-slate-950 px-5 py-2 text-xs font-bold rounded-xl transition disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer shadow-lg shadow-cyan-500/10"
            >
              {loading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" /> Enregistrement...
                </>
              ) : (
                <>
                  <Save className="w-4 h-4" /> {isCashierMode ? 'Valider la Transaction' : "Enregistrer l'Écriture"}
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

