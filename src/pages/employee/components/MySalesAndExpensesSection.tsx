import React, { useState, useMemo, useEffect, useCallback } from "react";
import {
  TrendingUp,
  Receipt,
  PlusCircle,
  CheckCircle2,
  XCircle,
  Calculator,
  Search,
  Sparkles,
  Lock,
  ShieldCheck,
  CalendarDays,
  X,
  ShoppingBag,
  Briefcase,
  ChevronLeft,
  ChevronRight,
  Send,
  BookOpenCheck,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { toast } from "sonner";
import {
  Employee,
  LedgerTransaction,
  AttendanceRecord,
  EmployeeContract,
  PayrollRecord,
  PayrollCycle,
  PayrollInputSnapshot,
  SalaryAdvance,
  PayrollBonus,
  PayrollDeduction,
} from "../../../types";
import {
  EffectiveWorkspaceControls,
  ExpenseClaim,
} from "../../../types/workspace";
import { CommissionEngine } from "../../../services/CommissionEngine";
import { extractRawOperationalProfileFromRecord, isExecutiveRbacRole } from "../../../domains/rbac/operationalProfilePolicy";
import {
  canDecideExpenseClaimRole,
  evaluateWorkspaceCommercialAccess,
  getHaitiLocalDate,
  resolveEffectiveWorkspaceControls,
} from "../../../domains/workspace/workspaceSettingsPolicy";
import { WorkspacePayrollSimulator } from "../../../services/payroll/WorkspacePayrollSimulator";
import { safeFetchJson } from "../../../utils/safeFetch";
import { toDateOnly } from "../../../utils/dateNormalization";
import { auth } from "../../../lib/firebase";

export interface MySalesAndExpensesSectionProps {
  employee: Employee;
  contract?: EmployeeContract;
  transactions: LedgerTransaction[];
  attendanceRecords: AttendanceRecord[];
  payrollRecords?: PayrollRecord[];
  payrollCycles?: PayrollCycle[];
  payrollInputsSnapshots?: PayrollInputSnapshot[];
  salaryAdvances?: SalaryAdvance[];
  payrollBonuses?: PayrollBonus[];
  payrollDeductions?: PayrollDeduction[];
  businessSettings?: any;
  workspaceControls?: EffectiveWorkspaceControls;
  payrollTaxPolicy?: Record<string, any>;
  payrollTaxHistory?: Record<string, any>[];
  expenseClaims?: ExpenseClaim[];
  deptName: string;
  branchName: string;
  onAddTransactionSim?: (tx: LedgerTransaction) => void;
  onRefreshWorkspaceData?: () => Promise<void> | void;
  tw?: any;
}

const EXCLUDED_KPI_STATUSES = new Set([
  "REVERSED",
  "CANCELLED",
  "CANCELED",
  "VOID",
  "PENDING",
  "REJECTED",
  "DRAFT",
]);

const SALE_CATEGORIES = [
  { value: "Vente Produits", label: "Vente Produits & Marchandises" },
  { value: "Vente Accessoires", label: "Vente Accessoires & Fournitures" },
  { value: "Vente Comptoir", label: "Vente Directe Comptoir" },
];

const SERVICE_CATEGORIES = [
  { value: "Prestation Service", label: "Prestation de Service / Soin" },
  { value: "Conseil & Accompagnement", label: "Conseil & Accompagnement" },
  { value: "Abonnement SaaS", label: "Abonnement / Forfait Service" },
  { value: "Maintenance & Support", label: "Maintenance & Intervention" },
];

function sanitizeUserError(err: any, fallback: string): string {
  const raw = typeof err?.message === "string" ? err.message.trim() : "";
  if (!raw || raw.startsWith("{") || raw.startsWith("[")) return fallback;
  return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
}

function getTxAmount(tx: LedgerTransaction): number {
  if (typeof tx.amount === "number" && Number.isFinite(tx.amount)) {
    return Math.abs(tx.amount);
  }
  const cents = (tx as any).amount_cents ?? (tx as any).amountCents;
  if (typeof cents === "number" && Number.isFinite(cents)) {
    return Math.abs(cents) / 100;
  }
  return 0;
}

function getTxCurrency(tx: LedgerTransaction): "HTG" | "USD" {
  return String(tx.currency || "HTG").trim().toUpperCase() === "USD" ? "USD" : "HTG";
}

function getTxDate(tx: LedgerTransaction): string {
  return (
    toDateOnly(tx.date) ||
    toDateOnly((tx as any).accountingDate) ||
    toDateOnly((tx as any).accounting_date) ||
    toDateOnly((tx as any).transactionDate) ||
    toDateOnly((tx as any).createdAt) ||
    ""
  );
}

function newIdempotencyKey(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export const MySalesAndExpensesSection: React.FC<MySalesAndExpensesSectionProps> = ({
  employee,
  contract,
  transactions,
  attendanceRecords,
  payrollRecords = [],
  payrollCycles = [],
  salaryAdvances = [],
  payrollBonuses = [],
  payrollDeductions = [],
  businessSettings,
  workspaceControls,
  payrollTaxPolicy,
  payrollTaxHistory = [],
  expenseClaims: propExpenseClaims = [],
  onAddTransactionSim,
  onRefreshWorkspaceData,
}) => {
  const [periodScope, setPeriodScope] = useState<"ACTIVE_RUNNING" | "CLOSED_PAYROLL" | "ALL">(
    "ACTIVE_RUNNING"
  );
  const [filterType, setFilterType] = useState<"ALL" | "INCOME" | "EXPENSE" | "ADVANCE">("ALL");
  const [filterCurrency, setFilterCurrency] = useState<"ALL" | "HTG" | "USD">("ALL");
  const [filterStatus, setFilterStatus] = useState<"ALL" | "POSTED" | "REVERSED" | "PENDING">("ALL");
  const [filterStartDate, setFilterStartDate] = useState("");
  const [filterEndDate, setFilterEndDate] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 10;

  // Commercial "Nouvelle transaction" modal state (shared modal for SALE & SERVICE)
  const [isTxModalOpen, setIsTxModalOpen] = useState(false);
  const [txMode, setTxMode] = useState<"SALE" | "SERVICE">("SALE");
  const [txDescription, setTxDescription] = useState("");
  const [txAmount, setTxAmount] = useState("");
  const [txCurrency, setTxCurrency] = useState<"HTG" | "USD">(
    String((contract as any)?.currency || (employee as any)?.currency || "HTG").toUpperCase() === "USD"
      ? "USD"
      : "HTG"
  );
  const [txDate, setTxDate] = useState<string>(() => getHaitiLocalDate());
  const [txCategory, setTxCategory] = useState<string>("Vente Produits");
  const [txPaymentMethod, setTxPaymentMethod] = useState<
    "CASH" | "MONCASH" | "NATCASH" | "BANK" | "CARD"
  >("MONCASH");
  const [txIdemKey, setTxIdemKey] = useState<string>(() => newIdempotencyKey("ws_sale"));
  const txLastSigRef = React.useRef<string>("");
  const [isSubmittingTx, setIsSubmittingTx] = useState(false);

  // Expense Claims state & modal
  const [localClaims, setLocalClaims] = useState<ExpenseClaim[]>(propExpenseClaims);
  const [isExpenseModalOpen, setIsExpenseModalOpen] = useState(false);
  const [expDescription, setExpDescription] = useState("");
  const [expAmount, setExpAmount] = useState("");
  const [expCurrency, setExpCurrency] = useState<"HTG" | "USD">("HTG");
  const [expDate, setExpDate] = useState<string>(() => getHaitiLocalDate());
  const [expCategory, setExpCategory] = useState("Frais Déplacement");
  const [expReceiptRef, setExpReceiptRef] = useState("");
  const [expIdemKey, setExpIdemKey] = useState<string>(() => newIdempotencyKey("ws_exp"));
  const expLastSigRef = React.useRef<string>("");
  const [isSubmittingExpense, setIsSubmittingExpense] = useState(false);
  const [processingClaimId, setProcessingClaimId] = useState<string | null>(null);
  const [rejectingClaimId, setRejectingClaimId] = useState<string | null>(null);
  const [rejectionReasonInput, setRejectionReasonInput] = useState("");
  const [settlementModeByClaim, setSettlementModeByClaim] = useState<
    Record<string, "PAYABLE" | "CASH" | "BANK">
  >({});

  // Payroll simulation selectors
  const [selectedCycleId, setSelectedCycleId] = useState<string>("AUTO_CURRENT");
  const [selectedSimCurrency, setSelectedSimCurrency] = useState<"HTG" | "USD">("HTG");

  useEffect(() => {
    setLocalClaims(propExpenseClaims || []);
  }, [propExpenseClaims]);

  const effectiveControls = useMemo<EffectiveWorkspaceControls>(() => {
    if (workspaceControls) return workspaceControls;
    return resolveEffectiveWorkspaceControls(businessSettings, {
      branchId: employee.branchId || (employee as any).branch_id,
      employeeId: employee.id,
    });
  }, [workspaceControls, businessSettings, employee]);

  const rawProfileInfo = useMemo(
    () => extractRawOperationalProfileFromRecord(employee as unknown as Record<string, unknown>),
    [employee]
  );
  const profileInput = rawProfileInfo.conflict ? "__CONFLICT__" : rawProfileInfo.rawValue;
  const isExec = isExecutiveRbacRole(employee.role);

  const salesDecision = useMemo(
    () =>
      evaluateWorkspaceCommercialAccess({
        role: employee.role,
        operationalProfile: profileInput,
        rawProfileConflict: rawProfileInfo.conflict,
        controls: effectiveControls,
        mode: "SALE",
        allowExecutiveRoleBypass: isExec,
      }),
    [employee.role, profileInput, rawProfileInfo.conflict, effectiveControls, isExec]
  );

  const servicesDecision = useMemo(
    () =>
      evaluateWorkspaceCommercialAccess({
        role: employee.role,
        operationalProfile: profileInput,
        rawProfileConflict: rawProfileInfo.conflict,
        controls: effectiveControls,
        mode: "SERVICE",
        allowExecutiveRoleBypass: isExec,
      }),
    [employee.role, profileInput, rawProfileInfo.conflict, effectiveControls, isExec]
  );

  const expenseDecision = useMemo(
    () =>
      evaluateWorkspaceCommercialAccess({
        role: employee.role,
        operationalProfile: profileInput,
        rawProfileConflict: rawProfileInfo.conflict,
        controls: effectiveControls,
        mode: "EXPENSE_CLAIM",
        allowExecutiveRoleBypass: isExec,
      }),
    [employee.role, profileInput, rawProfileInfo.conflict, effectiveControls, isExec]
  );

  const canDecideClaims = useMemo(
    () => canDecideExpenseClaimRole(employee.role),
    [employee.role]
  );

  const currentActorUid = auth?.currentUser?.uid || employee.firebase_uid || employee.id;

  const refreshClaimsOnly = useCallback(async () => {
    const bizId = employee.business_id || (employee as any).businessId;
    if (!bizId || !auth?.currentUser) return;
    try {
      const res = await safeFetchJson<{ expenseClaims?: ExpenseClaim[] }>(
        `/api/workspace/expense-claims?businessId=${encodeURIComponent(bizId)}`
      );
      if (Array.isArray(res?.expenseClaims)) {
        setLocalClaims(res.expenseClaims);
      }
    } catch (err: any) {
      toast.error(
        sanitizeUserError(err, "Impossible d'actualiser les notes de frais.")
      );
    }
  }, [employee.business_id, (employee as any).businessId]);

  // Scoped transactions for this collaborator (no duplicate client onSnapshot!)
  const employeeIdSet = useMemo(
    () =>
      new Set(
        [
          employee.id,
          (employee as any).employee_id,
          employee.firebase_uid,
          (employee as any).uid,
        ]
          .filter(Boolean)
          .map((v) => String(v).trim())
      ),
    [employee]
  );

  const myTransactions = useMemo(() => {
    const empEmail = String(employee.email || "").trim().toLowerCase();
    return (transactions || []).filter((t) => {
      if (!t) return false;
      const ids = [
        t.employeeId,
        (t as any).employee_id,
        (t as any).employeeUid,
        (t as any).employee_uid,
      ]
        .filter(Boolean)
        .map((v) => String(v).trim());
      if (ids.some((id) => employeeIdSet.has(id))) return true;
      const txEmails = [
        (t as any).employeeEmail,
        (t as any).employee_email,
      ]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase());
      if (empEmail && txEmails.includes(empEmail)) return true;
      const createdBy = String((t as any).createdBy || (t as any).signerId || "").trim();
      if (!ids.length && createdBy && employeeIdSet.has(createdBy)) return true;
      return false;
    });
  }, [transactions, employeeIdSet, employee.email]);

  const closedPayrollRecords = useMemo(() => {
    return (payrollRecords || []).filter((p) =>
      ["VALIDATED", "APPROVED", "PAID", "LOCKED", "SEALED", "FINALIZED", "CLOSED"].includes(
        String(p.status || "").toUpperCase()
      )
    );
  }, [payrollRecords]);

  // Fixed getClosedPayrollInfo (removed broken dayOfMonth <= 15 unconditional heuristic!)
  const getClosedPayrollInfo = useMemo(() => {
    return (t: LedgerTransaction): { isClosed: boolean; periodLabel?: string } => {
      const st = String(t.status || "").toUpperCase();
      if (
        st === "LOCKED" ||
        st === "PAID" ||
        st === "CLOSED" ||
        (t as any).isLocked === true ||
        (t as any).payroll_synced === true ||
        (t as any).is_closed === true
      ) {
        return {
          isClosed: true,
          periodLabel: (t as any).payroll_cycle_id || (t as any).period || "Paie Clôturée",
        };
      }

      const tDateStr = getTxDate(t);
      if (!tDateStr) return { isClosed: false };
      const tYearMonth = tDateStr.slice(0, 7);
      const dayOfMonth = parseInt(tDateStr.slice(8, 10), 10);

      for (const c of payrollCycles || []) {
        const cStatus = String(c.status || "").toUpperCase();
        if (!["CLOSED", "SEALED", "PAID", "FINALIZED", "LOCKED"].includes(cStatus)) continue;
        const start = toDateOnly((c as any).period_start || (c as any).periodStart || c.startDate);
        const end = toDateOnly((c as any).period_end || (c as any).periodEnd || c.endDate);
        if (start && end && tDateStr >= start && tDateStr <= end) {
          return { isClosed: true, periodLabel: c.periodKey || c.id };
        }
      }

      for (const p of closedPayrollRecords) {
        const start = toDateOnly((p as any).period_start || (p as any).periodStart);
        const end = toDateOnly((p as any).period_end || (p as any).periodEnd);
        if (start && end && tDateStr >= start && tDateStr <= end) {
          return { isClosed: true, periodLabel: p.cycleId || "Période Clôturée" };
        }

        const cycle = String(p.cycleId || p.payroll_cycle_id || "").toUpperCase();
        const pYearMonth = p.generated_at ? String(p.generated_at).slice(0, 7) : "";
        const isSameMonth =
          pYearMonth === tYearMonth ||
          cycle.includes(tYearMonth) ||
          cycle.includes(tYearMonth.replace("-", ""));

        if (isSameMonth) {
          if (
            (cycle.includes("Q1") || cycle.includes("QUINZAINE_1") || cycle.includes("FIRST")) &&
            dayOfMonth <= 15
          ) {
            return { isClosed: true, periodLabel: p.cycleId || "Quinzaine 1 Clôturée" };
          }
          if (
            (cycle.includes("Q2") || cycle.includes("QUINZAINE_2") || cycle.includes("SECOND")) &&
            dayOfMonth >= 16
          ) {
            return { isClosed: true, periodLabel: p.cycleId || "Quinzaine 2 Clôturée" };
          }
        }
      }

      return { isClosed: false };
    };
  }, [closedPayrollRecords, payrollCycles]);

  const closedTransactions = useMemo(
    () => myTransactions.filter((t) => getClosedPayrollInfo(t).isClosed),
    [myTransactions, getClosedPayrollInfo]
  );

  const activeRunningTransactions = useMemo(
    () => myTransactions.filter((t) => !getClosedPayrollInfo(t).isClosed),
    [myTransactions, getClosedPayrollInfo]
  );

  const activeSet = useMemo(() => {
    if (periodScope === "CLOSED_PAYROLL") return closedTransactions;
    if (periodScope === "ALL") return myTransactions;
    return activeRunningTransactions;
  }, [periodScope, closedTransactions, myTransactions, activeRunningTransactions]);

  // Separate HTG and USD KPI aggregates, strictly excluding REVERSED / CANCELLED / PENDING
  const kpiSummary = useMemo(() => {
    const empty = { sales: 0, commissions: 0, advances: 0, excludedCount: 0 };
    const result: Record<"HTG" | "USD", typeof empty> = {
      HTG: { ...empty },
      USD: { ...empty },
    };

    for (const tx of activeSet) {
      const cur = getTxCurrency(tx);
      const st = String(tx.status || "POSTED").toUpperCase();
      const type = String(tx.type || "").toUpperCase();
      const amt = getTxAmount(tx);

      if (type === "INCOME") {
        if (EXCLUDED_KPI_STATUSES.has(st)) {
          result[cur].excludedCount += 1;
          continue;
        }
        result[cur].sales += amt;
        const txDate = getTxDate(tx) || undefined;
        const rate = CommissionEngine.resolveCommissionRate(employee, contract, txDate) ?? 0;
        const snapComm =
          (tx as any).commission_amount ??
          (tx as any).commission ??
          (tx as any).metadata?.commissionSnapshot?.commissionAmount;
        const comm =
          snapComm !== undefined && snapComm !== null
            ? Number(snapComm) || 0
            : rate > 0
              ? amt * rate
              : 0;
        result[cur].commissions += comm;
      } else if (type === "ADVANCE" && !EXCLUDED_KPI_STATUSES.has(st)) {
        result[cur].advances += amt;
      }
    }

    return result;
  }, [activeSet, employee, contract]);

  // Expense claims KPI summary per currency
  const claimsSummary = useMemo(() => {
    const res = {
      HTG: { approvedOrPosted: 0, pending: 0 },
      USD: { approvedOrPosted: 0, pending: 0 },
    };
    for (const c of localClaims) {
      const cur = c.currency === "USD" ? "USD" : "HTG";
      if (!employeeIdSet.has(String(c.employeeId || "").trim()) && c.employeeUid !== currentActorUid) {
        continue;
      }
      if (c.status === "APPROVED" || c.status === "POSTED") {
        res[cur].approvedOrPosted += Number(c.amount || 0);
      } else if (c.status === "PENDING") {
        res[cur].pending += Number(c.amount || 0);
      }
    }
    return res;
  }, [localClaims, employeeIdSet, currentActorUid]);

  // Unified Payroll Simulation via WorkspacePayrollSimulator (SSOT!)
  const mergedTaxConfig = useMemo(() => {
    const baseHistory =
      Array.isArray(payrollTaxHistory) && payrollTaxHistory.length > 0
        ? payrollTaxHistory
        : Array.isArray(businessSettings?.tax_config?.history)
          ? businessSettings.tax_config.history
          : [];
    if (!payrollTaxPolicy && baseHistory.length === 0) return undefined;
    return {
      ...(businessSettings?.tax_config || {}),
      ...(payrollTaxPolicy || {}),
      ...(baseHistory.length > 0 ? { history: baseHistory } : {}),
    };
  }, [businessSettings?.tax_config, payrollTaxPolicy, payrollTaxHistory]);

  const simulation = useMemo(() => {
    return WorkspacePayrollSimulator.simulate({
      employee,
      contract,
      transactions: myTransactions,
      expenseClaims: localClaims,
      payrollRecords,
      payrollCycles,
      salaryAdvances,
      payrollBonuses,
      payrollDeductions,
      businessSettings,
      taxConfig: mergedTaxConfig,
      selectedCycleId: selectedCycleId === "AUTO_CURRENT" ? null : selectedCycleId,
      referenceDate: getHaitiLocalDate(),
    });
  }, [
    employee,
    contract,
    myTransactions,
    localClaims,
    payrollRecords,
    payrollCycles,
    salaryAdvances,
    payrollBonuses,
    payrollDeductions,
    businessSettings,
    mergedTaxConfig,
    selectedCycleId,
  ]);

  useEffect(() => {
    if (
      simulation.currencies.length > 0 &&
      !simulation.currencies.includes(selectedSimCurrency)
    ) {
      setSelectedSimCurrency(simulation.primaryCurrency);
    }
  }, [simulation.currencies, simulation.primaryCurrency, selectedSimCurrency]);

  const activeSimBreakdown =
    simulation.byCurrency[selectedSimCurrency] ||
    simulation.byCurrency[simulation.primaryCurrency];

  // Filtered & paginated table rows
  const filteredTransactions = useMemo(() => {
    return activeSet
      .filter((t) => {
        if (filterType !== "ALL" && String(t.type || "").toUpperCase() !== filterType) {
          return false;
        }
        if (filterCurrency !== "ALL" && getTxCurrency(t) !== filterCurrency) {
          return false;
        }
        if (filterStatus !== "ALL") {
          const st = String(t.status || "POSTED").toUpperCase();
          if (filterStatus === "REVERSED") {
            if (st !== "REVERSED" && st !== "CANCELLED" && st !== "CANCELED" && st !== "VOID") {
              return false;
            }
          } else if (st !== filterStatus) {
            return false;
          }
        }
        const txDate = getTxDate(t);
        if (filterStartDate && txDate && txDate < filterStartDate) return false;
        if (filterEndDate && txDate && txDate > filterEndDate) return false;
        if (searchQuery.trim()) {
          const q = searchQuery.toLowerCase();
          const matchDesc = String(t.description || "").toLowerCase().includes(q);
          const matchCat = String(t.category || "").toLowerCase().includes(q);
          const matchId = String(t.id || "").toLowerCase().includes(q);
          if (!matchDesc && !matchCat && !matchId) return false;
        }
        return true;
      })
      .sort((a, b) => getTxDate(b).localeCompare(getTxDate(a)));
  }, [
    activeSet,
    filterType,
    filterCurrency,
    filterStatus,
    filterStartDate,
    filterEndDate,
    searchQuery,
  ]);

  const totalPages = Math.max(1, Math.ceil(filteredTransactions.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedTransactions = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredTransactions.slice(start, start + pageSize);
  }, [filteredTransactions, safePage]);

  useEffect(() => {
    setCurrentPage(1);
  }, [periodScope, filterType, filterCurrency, filterStatus, filterStartDate, filterEndDate, searchQuery]);

  const openTransactionModal = (mode: "SALE" | "SERVICE") => {
    const decision = mode === "SERVICE" ? servicesDecision : salesDecision;
    if (!decision.allowed) {
      toast.error(decision.reason);
      return;
    }
    setTxMode(mode);
    setTxCategory(mode === "SERVICE" ? SERVICE_CATEGORIES[0].value : SALE_CATEGORIES[0].value);
    setTxDate(getHaitiLocalDate());
    setTxDescription("");
    setTxAmount("");
    txLastSigRef.current = "";
    setTxIdemKey(newIdempotencyKey(`ws_${mode.toLowerCase()}`));
    setIsTxModalOpen(true);
  };

  const openExpenseModal = () => {
    if (!expenseDecision.allowed) {
      toast.error(expenseDecision.reason);
      return;
    }
    setExpDescription("");
    setExpAmount("");
    setExpCurrency("HTG");
    setExpDate(getHaitiLocalDate());
    setExpCategory("Frais Déplacement");
    setExpReceiptRef("");
    expLastSigRef.current = "";
    setExpIdemKey(newIdempotencyKey("ws_exp"));
    setIsExpenseModalOpen(true);
  };

  const previewRateForModal = useMemo(
    () => CommissionEngine.resolveCommissionRate(employee, contract, txDate || undefined) ?? 0,
    [employee, contract, txDate]
  );

  // Submit SALE / SERVICE via backend-enforced POST /api/workspace/sales
  const handleSaveCommercialTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingTx) return;

    const decision = txMode === "SERVICE" ? servicesDecision : salesDecision;
    if (!decision.allowed) {
      toast.error(decision.reason);
      return;
    }

    const parsedAmount = parseFloat(txAmount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      toast.error("Veuillez saisir un montant valide strictement supérieur à zéro.");
      return;
    }

    const bizId = employee.business_id || (employee as any).businessId;
    if (!bizId) {
      toast.error("Contexte d'entreprise introuvable.");
      return;
    }

    const resolvedDescription =
      txDescription.trim() ||
      `${txMode === "SERVICE" ? "Prestation de service" : "Vente directe"} — ${employee.name}`;
    const resolvedDate = txDate || getHaitiLocalDate();
    const payloadSig = JSON.stringify({
      bizId,
      txMode,
      amountCents: Math.round(parsedAmount * 100),
      txCurrency,
      txPaymentMethod,
      resolvedDate,
      txCategory,
      resolvedDescription,
    });
    let effectiveKey = txIdemKey;
    if (!effectiveKey || (txLastSigRef.current && txLastSigRef.current !== payloadSig)) {
      effectiveKey = newIdempotencyKey(`ws_${txMode.toLowerCase()}`);
      setTxIdemKey(effectiveKey);
    }
    txLastSigRef.current = payloadSig;

    setIsSubmittingTx(true);
    try {
      const res = await safeFetchJson<{
        entry: LedgerTransaction;
        transactionId: string;
        replayed?: boolean;
      }>("/api/workspace/sales", {
        method: "POST",
        headers: {
          "x-idempotency-key": effectiveKey,
        },
        body: JSON.stringify({
          businessId: bizId,
          transactionKind: txMode,
          amount: parsedAmount,
          amountCents: Math.round(parsedAmount * 100),
          currency: txCurrency,
          paymentMethod: txPaymentMethod,
          accountingDate: resolvedDate,
          category: txCategory,
          description: resolvedDescription,
          businessReference: effectiveKey,
        }),
      });

      if (res?.entry && onAddTransactionSim) {
        onAddTransactionSim(res.entry);
      }
      await onRefreshWorkspaceData?.();

      txLastSigRef.current = "";
      setTxIdemKey(newIdempotencyKey(`ws_${txMode.toLowerCase()}`));
      toast.success(
        `${txMode === "SERVICE" ? "Prestation de service" : "Vente"} de ${parsedAmount.toLocaleString("fr-FR")} ${txCurrency} enregistrée.`
      );
      setIsTxModalOpen(false);
    } catch (err: any) {
      toast.error(
        sanitizeUserError(err, "Impossible d'enregistrer l'opération commerciale.")
      );
    } finally {
      setIsSubmittingTx(false);
    }
  };

  // Submit Note de frais (DRAFT or PENDING) via POST /api/workspace/expense-claims
  const handleSaveExpenseClaim = async (submitImmediately: boolean) => {
    if (isSubmittingExpense) return;
    if (!expenseDecision.allowed) {
      toast.error(expenseDecision.reason);
      return;
    }

    const parsedAmount = parseFloat(expAmount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      toast.error("Veuillez saisir un montant de note de frais valide.");
      return;
    }
    if (!expDescription.trim()) {
      toast.error("Le motif de la dépense est obligatoire.");
      return;
    }

    const bizId = employee.business_id || (employee as any).businessId;
    if (!bizId) {
      toast.error("Contexte d'entreprise introuvable.");
      return;
    }

    const resolvedExpDate = expDate || getHaitiLocalDate();
    const expPayloadSig = JSON.stringify({
      bizId,
      amountCents: Math.round(parsedAmount * 100),
      expCurrency,
      resolvedExpDate,
      expCategory,
      description: expDescription.trim(),
      receiptRef: expReceiptRef.trim(),
      submitImmediately,
    });
    let effectiveExpKey = expIdemKey;
    if (!effectiveExpKey || (expLastSigRef.current && expLastSigRef.current !== expPayloadSig)) {
      effectiveExpKey = newIdempotencyKey("ws_exp");
      setExpIdemKey(effectiveExpKey);
    }
    expLastSigRef.current = expPayloadSig;

    setIsSubmittingExpense(true);
    try {
      const res = await safeFetchJson<{ claim: ExpenseClaim }>("/api/workspace/expense-claims", {
        method: "POST",
        headers: {
          "x-idempotency-key": `${effectiveExpKey}_${submitImmediately ? "sub" : "dft"}`,
        },
        body: JSON.stringify({
          businessId: bizId,
          amount: parsedAmount,
          amountCents: Math.round(parsedAmount * 100),
          currency: expCurrency,
          expenseDate: resolvedExpDate,
          category: expCategory,
          description: expDescription.trim(),
          receiptRef: expReceiptRef.trim(),
          submitImmediately,
        }),
      });

      if (res?.claim) {
        setLocalClaims((prev) => [
          res.claim,
          ...prev.filter((c) => c.id !== res.claim.id),
        ]);
      }
      await refreshClaimsOnly();
      await onRefreshWorkspaceData?.();

      expLastSigRef.current = "";
      setExpIdemKey(newIdempotencyKey("ws_exp"));
      toast.success(
        submitImmediately
          ? `Note de frais de ${parsedAmount.toLocaleString("fr-FR")} ${expCurrency} soumise pour approbation.`
          : "Brouillon de note de frais enregistré."
      );
      setIsExpenseModalOpen(false);
    } catch (err: any) {
      toast.error(sanitizeUserError(err, "Impossible d'enregistrer la note de frais."));
    } finally {
      setIsSubmittingExpense(false);
    }
  };

  const handleSubmitDraftClaim = async (claim: ExpenseClaim) => {
    if (processingClaimId) return;
    setProcessingClaimId(claim.id);
    try {
      const res = await safeFetchJson<{ claim: ExpenseClaim }>(
        `/api/workspace/expense-claims/${encodeURIComponent(claim.id)}/submit`,
        {
          method: "POST",
          headers: { "x-idempotency-key": `sub_${claim.id}` },
          body: JSON.stringify({ businessId: claim.business_id }),
        }
      );
      if (res?.claim) {
        setLocalClaims((prev) => prev.map((c) => (c.id === claim.id ? res.claim : c)));
      }
      toast.success("Note de frais soumise pour approbation.");
    } catch (err: any) {
      toast.error(sanitizeUserError(err, "Impossible de soumettre le brouillon."));
    } finally {
      setProcessingClaimId(null);
    }
  };

  const handleDecideClaim = async (
    claim: ExpenseClaim,
    decision: "APPROVED" | "REJECTED",
    reason?: string
  ) => {
    if (processingClaimId) return;
    setProcessingClaimId(claim.id);
    try {
      const res = await safeFetchJson<{ claim: ExpenseClaim }>(
        `/api/workspace/expense-claims/${encodeURIComponent(claim.id)}/decision`,
        {
          method: "POST",
          headers: { "x-idempotency-key": `dec_${claim.id}_${decision}` },
          body: JSON.stringify({
            businessId: claim.business_id,
            decision,
            ...(reason ? { rejectionReason: reason } : {}),
          }),
        }
      );
      if (res?.claim) {
        setLocalClaims((prev) => prev.map((c) => (c.id === claim.id ? res.claim : c)));
      }
      setRejectingClaimId(null);
      setRejectionReasonInput("");
      toast.success(
        decision === "APPROVED" ? "Note de frais approuvée." : "Note de frais rejetée."
      );
    } catch (err: any) {
      toast.error(sanitizeUserError(err, "Impossible de traiter la décision."));
    } finally {
      setProcessingClaimId(null);
    }
  };

  const handlePostClaimToLedger = async (claim: ExpenseClaim) => {
    if (processingClaimId) return;
    const settlementMode = settlementModeByClaim[claim.id] || "PAYABLE";
    setProcessingClaimId(claim.id);
    try {
      const res = await safeFetchJson<{ claim: ExpenseClaim; ledgerEntry?: LedgerTransaction }>(
        `/api/workspace/expense-claims/${encodeURIComponent(claim.id)}/post`,
        {
          method: "POST",
          headers: { "x-idempotency-key": `post_${claim.id}_${settlementMode}` },
          body: JSON.stringify({ businessId: claim.business_id, settlementMode }),
        }
      );
      if (res?.claim) {
        setLocalClaims((prev) => prev.map((c) => (c.id === claim.id ? res.claim : c)));
      }
      if (res?.ledgerEntry && onAddTransactionSim) {
        onAddTransactionSim(res.ledgerEntry);
      }
      await onRefreshWorkspaceData?.();
      toast.success("Note de frais comptabilisée au Grand Livre officiel.");
    } catch (err: any) {
      toast.error(sanitizeUserError(err, "Impossible de comptabiliser la note de frais."));
    } finally {
      setProcessingClaimId(null);
    }
  };

  const activeCurrencyKpi = kpiSummary[selectedSimCurrency] || kpiSummary.HTG;

  return (
    <div className="space-y-8">
      {/* HEADER & ACTION BUTTONS (Phase 2: two distinct commercial buttons + Phase 3 expense claim button) */}
      <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4 border-b border-slate-800/60 pb-6">
        <div>
          <h3 className="text-lg font-black text-slate-100 uppercase tracking-tight flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-emerald-400" />
            Ventes, Services, Notes de Frais & Simulation de Paie
          </h3>
          <p className="text-xs text-slate-400 font-mono mt-0.5">
            Saisie sécurisée, séparation HTG/USD et estimation synchronisée avec le moteur de paie.
          </p>
        </div>

        <div className="flex flex-wrap gap-2.5">
          <button
            type="button"
            disabled={!salesDecision.allowed}
            title={salesDecision.reason}
            onClick={() => openTransactionModal("SALE")}
            className={`px-4 py-2 font-black text-xs uppercase tracking-wider rounded-xl transition flex items-center gap-2 ${
              salesDecision.allowed
                ? "bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-lg shadow-emerald-500/20 cursor-pointer"
                : "bg-slate-900 text-slate-500 border border-slate-800 cursor-not-allowed opacity-70"
            }`}
          >
            <ShoppingBag className="w-4 h-4" />
            Saisir une vente
          </button>

          <button
            type="button"
            disabled={!servicesDecision.allowed}
            title={servicesDecision.reason}
            onClick={() => openTransactionModal("SERVICE")}
            className={`px-4 py-2 font-black text-xs uppercase tracking-wider rounded-xl transition flex items-center gap-2 border ${
              servicesDecision.allowed
                ? "bg-cyan-500 hover:bg-cyan-400 text-slate-950 border-cyan-400 shadow-lg shadow-cyan-500/20 cursor-pointer"
                : "bg-slate-900 text-slate-500 border-slate-800 cursor-not-allowed opacity-70"
            }`}
          >
            <Briefcase className="w-4 h-4" />
            Saisir un service
          </button>

          {expenseDecision.allowed ? (
            <button
              type="button"
              onClick={openExpenseModal}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 font-bold text-xs uppercase tracking-wider rounded-xl transition flex items-center gap-2 cursor-pointer"
            >
              <Receipt className="w-4 h-4 text-cyan-400" />
              Déclarer une note de frais
            </button>
          ) : (
            <span
              title={expenseDecision.reason}
              className="px-3.5 py-2 bg-slate-900 text-slate-500 border border-slate-800 font-bold text-xs rounded-xl flex items-center gap-2"
            >
              <Lock className="w-3.5 h-3.5 text-amber-400" />
              Notes de frais verrouillées
            </span>
          )}
        </div>
      </div>

      {/* PERIOD SCOPE & SIMULATION CURRENCY BAR */}
      <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-3 p-4 rounded-2xl bg-slate-950 border border-slate-800">
        <div className="flex flex-wrap items-center gap-2">
          <CalendarDays className="w-4 h-4 text-cyan-400" />
          <span className="text-xs font-mono font-bold text-slate-200 uppercase tracking-wider">
            Périmètre :
          </span>
          {(
            [
              { id: "ACTIVE_RUNNING", label: "Période en cours", count: activeRunningTransactions.length },
              { id: "CLOSED_PAYROLL", label: "Périodes clôturées", count: closedTransactions.length },
              { id: "ALL", label: "Tout", count: myTransactions.length },
            ] as const
          ).map((scope) => (
            <button
              key={scope.id}
              type="button"
              onClick={() => setPeriodScope(scope.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-mono font-bold transition cursor-pointer flex items-center gap-2 border ${
                periodScope === scope.id
                  ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/50"
                  : "bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200"
              }`}
            >
              <span>{scope.label}</span>
              <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-slate-950 text-slate-300 font-black">
                {scope.count}
              </span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] font-mono text-slate-400 uppercase">Devise affichée :</span>
          {(["HTG", "USD"] as const).map((cur) => (
            <button
              key={cur}
              type="button"
              onClick={() => setSelectedSimCurrency(cur)}
              className={`px-3 py-1 rounded-lg text-xs font-mono font-black border transition cursor-pointer ${
                selectedSimCurrency === cur
                  ? "bg-cyan-500 text-slate-950 border-cyan-400"
                  : "bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200"
              }`}
            >
              {cur}
            </button>
          ))}
        </div>
      </div>

      {/* KPI METRICS OVERVIEW (Strictly separated by currency & excluding reversed/cancelled/pending) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-5 rounded-2xl bg-slate-950/60 border border-slate-800/80 flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono font-bold text-slate-400 uppercase tracking-wider">
              Ventes Valides ({selectedSimCurrency})
            </span>
            <ShoppingBag className="w-4 h-4 text-emerald-400" />
          </div>
          <div>
            <div className="text-2xl font-black font-mono text-slate-100">
              {activeCurrencyKpi.sales.toLocaleString("fr-FR")} {selectedSimCurrency}
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-1 block">
              {activeCurrencyKpi.excludedCount > 0
                ? `${activeCurrencyKpi.excludedCount} opération(s) annulée(s)/en attente exclue(s)`
                : "Hors écritures annulées ou en attente"}
            </span>
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-slate-950/60 border border-slate-800/80 flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono font-bold text-slate-400 uppercase tracking-wider">
              Commissions ({selectedSimCurrency})
            </span>
            <TrendingUp className="w-4 h-4 text-cyan-400" />
          </div>
          <div>
            <div className="text-2xl font-black font-mono text-cyan-400">
              +{Math.round(activeCurrencyKpi.commissions * 100) / 100} {selectedSimCurrency}
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-1 block">
              Taux actuel: {CommissionEngine.formatCommissionRateDisplay(previewRateForModal)}
            </span>
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-slate-950/60 border border-slate-800/80 flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono font-bold text-slate-400 uppercase tracking-wider">
              Notes de Frais & Avances ({selectedSimCurrency})
            </span>
            <Receipt className="w-4 h-4 text-amber-400" />
          </div>
          <div>
            <div className="text-xl font-black font-mono text-amber-400">
              Frais approuvés: {claimsSummary[selectedSimCurrency].approvedOrPosted.toLocaleString("fr-FR")} {selectedSimCurrency}
            </div>
            <div className="text-[10px] font-mono text-slate-400 mt-1 flex justify-between">
              <span>En attente: {claimsSummary[selectedSimCurrency].pending.toLocaleString("fr-FR")}</span>
              <span>Avances: {activeCurrencyKpi.advances.toLocaleString("fr-FR")}</span>
            </div>
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-gradient-to-br from-cyan-950/40 to-slate-950 border border-cyan-500/30 flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono font-bold text-cyan-300 uppercase tracking-wider flex items-center gap-1">
              <Sparkles className="w-3 h-3 text-cyan-400" /> Estimation Net ({selectedSimCurrency})
            </span>
            <Calculator className="w-4 h-4 text-cyan-300" />
          </div>
          <div>
            <div className="text-2xl font-black font-mono text-cyan-300">
              {(activeSimBreakdown?.netPayEstimate ?? 0).toLocaleString("fr-FR")} {selectedSimCurrency}
            </div>
            <span className="text-[10px] font-mono text-slate-400 mt-1 block">
              {activeSimBreakdown?.state === "PAIE_CLOTUREE"
                ? "Paie clôturée / finale"
                : activeSimBreakdown?.state === "CALCULE_MOTEUR_PAIE"
                  ? "Calculé par le moteur de paie"
                  : "Estimation en cours (lecture seule)"}
            </span>
          </div>
        </div>
      </div>

      {/* PHASE 5: PAYROLL SIMULATION BREAKDOWN */}
      <div className="p-6 rounded-2xl bg-slate-950 border border-slate-800 space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-800/80 pb-4">
          <div>
            <h4 className="text-xs font-black text-slate-100 uppercase tracking-wider flex items-center gap-2">
              <Calculator className="w-4 h-4 text-cyan-400" />
              Suivi & Simulation de Paie ({activeSimBreakdown?.periodLabel || simulation.periodLabel})
            </h4>
            <p className="text-[11px] text-slate-400 mt-0.5 font-mono">
              Période : {activeSimBreakdown?.periodStart} → {activeSimBreakdown?.periodEnd} | Régime :{" "}
              {activeSimBreakdown?.payRegime} ({activeSimBreakdown?.frequency})
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={selectedCycleId}
              onChange={(e) => setSelectedCycleId(e.target.value)}
              className="bg-slate-900 border border-slate-700 rounded-xl px-3 py-1.5 text-xs font-mono text-slate-200 outline-none"
            >
              <option value="AUTO_CURRENT">Période active automatique</option>
              {payrollCycles.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.periodKey || c.id} ({c.status})
                </option>
              ))}
            </select>

            <span
              className={`text-[10px] font-mono px-2.5 py-1 rounded-lg uppercase font-black border ${
                activeSimBreakdown?.state === "PAIE_CLOTUREE"
                  ? "bg-slate-900 text-cyan-300 border-cyan-500/40"
                  : activeSimBreakdown?.state === "CALCULE_MOTEUR_PAIE"
                    ? "bg-indigo-500/10 text-indigo-300 border-indigo-500/30"
                    : "bg-emerald-500/10 text-emerald-300 border-emerald-500/30"
              }`}
            >
              {activeSimBreakdown?.state === "PAIE_CLOTUREE"
                ? "Paie clôturée / finale"
                : activeSimBreakdown?.state === "CALCULE_MOTEUR_PAIE"
                  ? "Calculé par le moteur de paie"
                  : "Estimation en cours"}
            </span>
          </div>
        </div>

        {activeSimBreakdown && (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs font-mono">
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-[9px] text-slate-400 uppercase block">Base Période</span>
                <span className="text-slate-100 font-bold">
                  {activeSimBreakdown.baseSalary.toLocaleString("fr-FR")} {activeSimBreakdown.currency}
                </span>
              </div>

              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-[9px] text-slate-400 uppercase block">Ventes Éligibles</span>
                <span className="text-slate-100 font-bold">
                  {activeSimBreakdown.commissionEligibleSalesTotal.toLocaleString("fr-FR")} {activeSimBreakdown.currency}
                </span>
                {activeSimBreakdown.excludedSalesCount > 0 && (
                  <span className="text-[9px] text-amber-400 block">
                    ({activeSimBreakdown.excludedSalesCount} exclue(s))
                  </span>
                )}
              </div>

              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-[9px] text-slate-400 uppercase block">
                  + Commissions ({activeSimBreakdown.effectiveCommissionRateDisplay})
                </span>
                <span className="text-emerald-400 font-bold">
                  +{activeSimBreakdown.commissionsEarned.toLocaleString("fr-FR")} {activeSimBreakdown.currency}
                </span>
              </div>

              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-[9px] text-slate-400 uppercase block">+ Primes / Heures Sup</span>
                <span className="text-emerald-300 font-bold">
                  +{(activeSimBreakdown.bonusesAndPrimes + activeSimBreakdown.overtimePay).toLocaleString("fr-FR")}{" "}
                  {activeSimBreakdown.currency}
                </span>
              </div>

              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-[9px] text-slate-400 uppercase block">= Salaire Brut</span>
                <span className="text-cyan-300 font-bold">
                  {activeSimBreakdown.grossPay.toLocaleString("fr-FR")} {activeSimBreakdown.currency}
                </span>
              </div>

              <div className="p-3 rounded-xl bg-cyan-950/60 border border-cyan-500/30">
                <span className="text-[9px] text-cyan-300 uppercase block font-bold">NET ESTIMÉ</span>
                <span className="text-cyan-200 font-black text-sm">
                  {activeSimBreakdown.netPayEstimate.toLocaleString("fr-FR")} {activeSimBreakdown.currency}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs font-mono">
              <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800 flex justify-between items-center">
                <span className="text-slate-400">
                  ONA Salarié ({activeSimBreakdown.statutoryDeductions.onaEnabled ? `${Math.round(activeSimBreakdown.statutoryDeductions.onaEmployeeRate * 10000) / 100}%` : "OFF"})
                </span>
                <span className="text-rose-400 font-bold">
                  -{activeSimBreakdown.statutoryDeductions.onaEmployee.toLocaleString("fr-FR")} {activeSimBreakdown.currency}
                </span>
              </div>

              <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800 flex justify-between items-center">
                <span className="text-slate-400">
                  OFATMA Salarié ({activeSimBreakdown.statutoryDeductions.ofatmaEnabled ? `${Math.round(activeSimBreakdown.statutoryDeductions.ofatmaEmployeeRate * 10000) / 100}%` : "OFF"})
                </span>
                <span className="text-rose-400 font-bold">
                  -{activeSimBreakdown.statutoryDeductions.ofatmaEmployee.toLocaleString("fr-FR")} {activeSimBreakdown.currency}
                </span>
              </div>

              <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800 flex justify-between items-center">
                <span className="text-slate-400">Avances & Retenues</span>
                <span className="text-rose-400 font-bold">
                  -{(activeSimBreakdown.advancesDeducted + activeSimBreakdown.manualDeductions + activeSimBreakdown.penalties).toLocaleString("fr-FR")}{" "}
                  {activeSimBreakdown.currency}
                </span>
              </div>

              <div className="p-3 rounded-xl bg-emerald-950/20 border border-emerald-800/40 flex justify-between items-center">
                <span className="text-emerald-300">Notes Frais Approuvées</span>
                <span className="text-emerald-300 font-bold">
                  +{activeSimBreakdown.approvedExpensesReimbursement.toLocaleString("fr-FR")} {activeSimBreakdown.currency}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 pt-1">
              <span>
                Charges patronales (non déduites du net salarié) : ONA +{activeSimBreakdown.statutoryDeductions.onaEmployer.toLocaleString("fr-FR")} | OFATMA +{activeSimBreakdown.statutoryDeductions.ofatmaEmployer.toLocaleString("fr-FR")} {activeSimBreakdown.currency}
              </span>
              {activeSimBreakdown.survivalFloorApplied && (
                <span className="text-amber-300 font-semibold">
                  Plancher de survie appliqué ({activeSimBreakdown.survivalFloorAmount.toLocaleString("fr-FR")} {activeSimBreakdown.currency})
                </span>
              )}
            </div>
          </>
        )}
      </div>

      {/* PHASE 3: DEDICATED EXPENSE CLAIMS WORKFLOW PANEL */}
      <div className="p-6 rounded-2xl bg-slate-950 border border-slate-800 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div>
            <h4 className="text-xs font-black text-slate-100 uppercase tracking-wider flex items-center gap-2">
              <Receipt className="w-4 h-4 text-cyan-400" />
              Notes de Frais (Workflow Brouillon → Attente → Approuvée → Comptabilisée)
            </h4>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Séparées du Grand Livre officiel tant qu&apos;elles ne sont pas approuvées et comptabilisées (séparation Maker-Checker).
            </p>
          </div>
          <span className="text-[10px] font-mono text-slate-400">
            {localClaims.length} note(s) de frais
          </span>
        </div>

        {localClaims.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center font-mono">
            Aucune note de frais déclarée.
          </p>
        ) : (
          <div className="space-y-2.5">
            {localClaims.map((claim) => {
              const isOwnerOfClaim =
                claim.createdByUid === currentActorUid || claim.employeeUid === currentActorUid;
              const isApproverOfClaim = claim.reviewedByUid === currentActorUid;
              const canApproveThisClaim = canDecideClaims && !isOwnerOfClaim;
              const canPostThisClaim = canDecideClaims && !isOwnerOfClaim && !isApproverOfClaim;
              const isBusy = processingClaimId === claim.id;

              return (
                <div
                  key={claim.id}
                  className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-slate-100">{claim.description}</span>
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase ${
                          claim.status === "POSTED"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : claim.status === "APPROVED"
                              ? "bg-cyan-500/20 text-cyan-300"
                              : claim.status === "REJECTED"
                                ? "bg-rose-500/20 text-rose-300"
                                : claim.status === "PENDING"
                                  ? "bg-amber-500/20 text-amber-300"
                                  : "bg-slate-800 text-slate-300"
                        }`}
                      >
                        {claim.status}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 font-mono">
                      {claim.expenseDate} • {claim.employeeName} • {claim.category}
                      {claim.receiptRef ? ` • Pièce: ${claim.receiptRef}` : ""}
                      {claim.ledgerTransactionId ? ` • GL: ${claim.ledgerTransactionId}` : ""}
                    </div>
                    {claim.rejectionReason && (
                      <div className="text-[11px] text-rose-300">
                        Motif rejet : {claim.rejectionReason}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-black text-slate-100 mr-2">
                      {Number(claim.amount || 0).toLocaleString("fr-FR")} {claim.currency}
                    </span>

                    {claim.status === "DRAFT" && isOwnerOfClaim && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleSubmitDraftClaim(claim)}
                        className="px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-black text-[11px] flex items-center gap-1"
                      >
                        <Send className="w-3 h-3" /> Soumettre
                      </button>
                    )}

                    {claim.status === "PENDING" && canApproveThisClaim && (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleDecideClaim(claim, "APPROVED")}
                          className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-[11px] flex items-center gap-1"
                        >
                          <CheckCircle2 className="w-3 h-3" /> Approuver
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setRejectingClaimId(claim.id);
                            setRejectionReasonInput("");
                          }}
                          className="px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/40 font-bold text-[11px] flex items-center gap-1"
                        >
                          <XCircle className="w-3 h-3" /> Rejeter
                        </button>
                      </>
                    )}

                    {claim.status === "APPROVED" && canPostThisClaim && (
                      <div className="flex items-center gap-1.5">
                        <select
                          aria-label="Mode de règlement comptable"
                          disabled={isBusy}
                          value={settlementModeByClaim[claim.id] || "PAYABLE"}
                          onChange={(e) =>
                            setSettlementModeByClaim((prev) => ({
                              ...prev,
                              [claim.id]: e.target.value as "PAYABLE" | "CASH" | "BANK",
                            }))
                          }
                          className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-[11px] font-mono text-slate-200 outline-none"
                        >
                          <option value="PAYABLE">À payer (2100)</option>
                          <option value="CASH">Caisse (1000)</option>
                          <option value="BANK">Banque (1010)</option>
                        </select>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handlePostClaimToLedger(claim)}
                          className="px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-slate-950 font-black text-[11px] flex items-center gap-1"
                        >
                          <BookOpenCheck className="w-3 h-3" /> Comptabiliser GL
                        </button>
                      </div>
                    )}

                    {claim.status === "PENDING" && canDecideClaims && isOwnerOfClaim && (
                      <span className="text-[10px] font-mono text-amber-400 border border-amber-700/50 bg-amber-950/30 px-2 py-1 rounded">
                        Maker-Checker : validation tierce requise
                      </span>
                    )}

                    {claim.status === "APPROVED" &&
                      canDecideClaims &&
                      (isOwnerOfClaim || isApproverOfClaim) && (
                        <span className="text-[10px] font-mono text-amber-400 border border-amber-700/50 bg-amber-950/30 px-2 py-1 rounded">
                          Séparation Maker-Checker : comptabilisation par un tiers requise
                        </span>
                      )}
                  </div>

                  {rejectingClaimId === claim.id && (
                    <div className="w-full flex gap-2 pt-2 border-t border-slate-800">
                      <input
                        type="text"
                        value={rejectionReasonInput}
                        onChange={(e) => setRejectionReasonInput(e.target.value)}
                        placeholder="Motif obligatoire du rejet..."
                        className="flex-1 bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 outline-none"
                      />
                      <button
                        type="button"
                        disabled={isBusy || !rejectionReasonInput.trim()}
                        onClick={() =>
                          handleDecideClaim(claim, "REJECTED", rejectionReasonInput.trim())
                        }
                        className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-bold disabled:opacity-50"
                      >
                        Confirmer Rejet
                      </button>
                      <button
                        type="button"
                        onClick={() => setRejectingClaimId(null)}
                        className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 text-xs"
                      >
                        Annuler
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* FILTER & SEARCH BAR (Phase 7: Type, Currency, Status, Date range, Search) */}
      <div className="p-4 rounded-2xl bg-slate-950 border border-slate-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(["ALL", "INCOME", "EXPENSE", "ADVANCE"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setFilterType(t)}
                className={`px-3 py-1.5 rounded-lg text-[10px] font-mono font-bold uppercase tracking-wider transition cursor-pointer border ${
                  filterType === t
                    ? "bg-cyan-500 text-slate-950 border-cyan-400 font-black"
                    : "bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200"
                }`}
              >
                {t === "ALL" && "Tout"}
                {t === "INCOME" && "Ventes & Services"}
                {t === "EXPENSE" && "Frais GL"}
                {t === "ADVANCE" && "Avances"}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={filterCurrency}
              onChange={(e) => setFilterCurrency(e.target.value as any)}
              className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200 outline-none"
            >
              <option value="ALL">Devises: Toutes</option>
              <option value="HTG">HTG</option>
              <option value="USD">USD</option>
            </select>

            <select
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value as any)}
              className={`bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200 outline-none`}
            >
              <option value="ALL">Statut: Tous</option>
              <option value="POSTED">POSTED</option>
              <option value="REVERSED">Annulées / Contrepassées</option>
              <option value="PENDING">PENDING</option>
            </select>

            <input
              type="date"
              value={filterStartDate}
              onChange={(e) => setFilterStartDate(e.target.value)}
              className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200 outline-none"
              title="Date début"
            />
            <input
              type="date"
              value={filterEndDate}
              onChange={(e) => setFilterEndDate(e.target.value)}
              className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200 outline-none"
              title="Date fin"
            />

            <div className="relative w-48">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Rechercher..."
                className="w-full bg-slate-900 border border-slate-800 focus:border-cyan-500 px-3 py-1.5 pr-8 rounded-lg text-xs text-slate-200 outline-none"
              />
              <Search className="w-3.5 h-3.5 text-slate-500 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>
        </div>
      </div>

      {/* TRANSACTIONS TABLE + PAGINATION */}
      <div className="rounded-2xl border border-slate-800 overflow-hidden bg-slate-950">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-900/80 border-b border-slate-800 text-[10px] font-mono uppercase text-slate-400 tracking-wider">
                <th className="py-3 px-4">Date & Réf</th>
                <th className="py-3 px-4">Description</th>
                <th className="py-3 px-4">Catégorie</th>
                <th className="py-3 px-4">Type</th>
                <th className="py-3 px-4 text-right">Montant</th>
                <th className="py-3 px-4 text-right">Commission</th>
                <th className="py-3 px-4 text-center">Statut</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs font-sans">
              {paginatedTransactions.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-500 text-xs font-mono">
                    Aucune transaction trouvée pour les critères sélectionnés.
                  </td>
                </tr>
              ) : (
                paginatedTransactions.map((tx) => {
                  const isIncome = tx.type === "INCOME";
                  const isExpense = tx.type === "EXPENSE";
                  const isAdvance = tx.type === "ADVANCE";
                  const cur = getTxCurrency(tx);
                  const amt = getTxAmount(tx);
                  const st = String(tx.status || "POSTED").toUpperCase();
                  const isExcluded = EXCLUDED_KPI_STATUSES.has(st);
                  const txDate = getTxDate(tx) || "-";
                  const txRate =
                    CommissionEngine.resolveCommissionRate(
                      employee,
                      contract,
                      txDate !== "-" ? txDate : undefined
                    ) ?? 0;
                  const comm = isExcluded
                    ? 0
                    : (tx as any).commission_amount ??
                      (tx as any).commission ??
                      (isIncome ? amt * txRate : 0);
                  const closedInfo = getClosedPayrollInfo(tx);
                  const payMethod = (tx as any).paymentMethod || tx.payment_method;

                  return (
                    <tr key={tx.id} className="hover:bg-slate-900/40 transition-colors">
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-300">
                        <div>{txDate}</div>
                        <div className="text-[9px] text-slate-500 uppercase">{tx.id}</div>
                      </td>

                      <td className="py-3 px-4 font-bold text-slate-200">
                        {tx.description}
                        {payMethod && (
                          <span className="ml-2 text-[9px] font-mono px-1.5 py-0.5 bg-slate-900 border border-slate-800 text-slate-400 rounded">
                            {payMethod}
                          </span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-slate-400 font-mono text-[11px]">
                        {tx.category || "Général"}
                      </td>

                      <td className="py-3 px-4 font-mono text-[10px] uppercase font-bold">
                        {isIncome && (
                          <span className="text-emerald-400">
                            {(tx as any).transactionKind === "SERVICE" ? "SERVICE" : "VENTE"}
                          </span>
                        )}
                        {isExpense && <span className="text-amber-400">FRAIS GL</span>}
                        {isAdvance && <span className="text-rose-400">AVANCE</span>}
                        {!isIncome && !isExpense && !isAdvance && (
                          <span className="text-slate-400">{tx.type}</span>
                        )}
                      </td>

                      <td
                        className={`py-3 px-4 text-right font-mono font-bold ${
                          isExcluded
                            ? "text-slate-500 line-through"
                            : isIncome
                              ? "text-emerald-400"
                              : "text-slate-200"
                        }`}
                      >
                        {isIncome ? "+" : "-"}
                        {amt.toLocaleString("fr-FR")} {cur}
                      </td>

                      <td className="py-3 px-4 text-right font-mono font-bold text-cyan-400">
                        {isIncome && !isExcluded
                          ? `+${(Math.round(Number(comm) * 100) / 100).toLocaleString("fr-FR")} ${cur}`
                          : "-"}
                      </td>

                      <td className="py-3 px-4 text-center">
                        {isExcluded ? (
                          <span className="text-[9px] font-mono px-2 py-0.5 rounded-full uppercase font-bold border bg-rose-500/10 text-rose-300 border-rose-500/30">
                            {st} (Exclu)
                          </span>
                        ) : closedInfo.isClosed ? (
                          <span className="text-[9px] font-mono px-2 py-0.5 rounded-full uppercase font-bold border bg-slate-900 text-slate-300 border-slate-700 inline-flex items-center gap-1">
                            <Lock className="w-2.5 h-2.5 text-cyan-400" />
                            {closedInfo.periodLabel || "Clôturé"}
                          </span>
                        ) : (
                          <span className="text-[9px] font-mono px-2 py-0.5 rounded-full uppercase font-bold border bg-emerald-500/10 text-emerald-400 border-emerald-500/20">
                            En cours
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {filteredTransactions.length > pageSize && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-slate-800 bg-slate-900/40 text-xs font-mono text-slate-400">
            <span>
              Page {safePage} / {totalPages} ({filteredTransactions.length} opérations)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 disabled:opacity-40 flex items-center gap-1"
              >
                <ChevronLeft className="w-3.5 h-3.5" /> Préc.
              </button>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 disabled:opacity-40 flex items-center gap-1"
              >
                Suiv. <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* SHARED MODAL: NOUVELLE TRANSACTION (SALE / SERVICE) */}
      <AnimatePresence>
        {isTxModalOpen && (
          <div className="fixed inset-0 z-[10001] flex items-center justify-center p-4">
            <div
              className="absolute inset-0 bg-slate-950/70 backdrop-blur-sm"
              onClick={() => !isSubmittingTx && setIsTxModalOpen(false)}
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="relative w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl z-10 space-y-4"
            >
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <h4 className="font-black text-slate-100 uppercase tracking-tight flex items-center gap-2 text-sm">
                  <PlusCircle className="w-4 h-4 text-emerald-400" />
                  Nouvelle transaction
                </h4>
                <button
                  type="button"
                  disabled={isSubmittingTx}
                  onClick={() => setIsTxModalOpen(false)}
                  className="text-slate-400 hover:text-slate-200"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Mode Switcher (strictly respects RBAC + profile + toggles) */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={!salesDecision.allowed}
                  onClick={() => {
                    setTxMode("SALE");
                    setTxCategory(SALE_CATEGORIES[0].value);
                  }}
                  className={`py-2 px-3 rounded-xl text-xs font-black uppercase border transition ${
                    txMode === "SALE"
                      ? "bg-emerald-500 text-slate-950 border-emerald-400"
                      : "bg-slate-950 text-slate-400 border-slate-800"
                  } disabled:opacity-40`}
                >
                  Vente Produits
                </button>
                <button
                  type="button"
                  disabled={!servicesDecision.allowed}
                  onClick={() => {
                    setTxMode("SERVICE");
                    setTxCategory(SERVICE_CATEGORIES[0].value);
                  }}
                  className={`py-2 px-3 rounded-xl text-xs font-black uppercase border transition ${
                    txMode === "SERVICE"
                      ? "bg-cyan-500 text-slate-950 border-cyan-400"
                      : "bg-slate-950 text-slate-400 border-slate-800"
                  } disabled:opacity-40`}
                >
                  Prestation Service
                </button>
              </div>

              <form onSubmit={handleSaveCommercialTransaction} className="space-y-4">
                <div>
                  <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                    Description / Client *
                  </label>
                  <input
                    type="text"
                    required
                    value={txDescription}
                    onChange={(e) => setTxDescription(e.target.value)}
                    placeholder={
                      txMode === "SERVICE"
                        ? "ex: Prestation complète client..."
                        : "ex: Vente pack produits #102"
                    }
                    className="w-full bg-slate-950 border border-slate-800 focus:border-cyan-500 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none"
                  />
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                      Montant *
                    </label>
                    <input
                      type="number"
                      required
                      min="0.01"
                      step="any"
                      value={txAmount}
                      onChange={(e) => setTxAmount(e.target.value)}
                      placeholder="5000"
                      className="w-full bg-slate-950 border border-slate-800 focus:border-cyan-500 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                    />
                  </div>

                  <div>
                    <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                      Devise
                    </label>
                    <select
                      value={txCurrency}
                      onChange={(e) => setTxCurrency(e.target.value as "HTG" | "USD")}
                      className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                    >
                      <option value="HTG">HTG</option>
                      <option value="USD">USD</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                      Mode de paiement
                    </label>
                    <select
                      value={txPaymentMethod}
                      onChange={(e) => setTxPaymentMethod(e.target.value as any)}
                      className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                    >
                      <option value="MONCASH">MonCash</option>
                      <option value="NATCASH">NatCash</option>
                      <option value="CASH">Comptant (Cash)</option>
                      <option value="BANK">Virement Bancaire</option>
                      <option value="CARD">Carte</option>
                    </select>
                  </div>

                  <div>
                    <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                      Date (Haïti)
                    </label>
                    <input
                      type="date"
                      value={txDate}
                      onChange={(e) => setTxDate(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                    Catégorie ({txMode === "SERVICE" ? "Services" : "Produits"})
                  </label>
                  <select
                    value={txCategory}
                    onChange={(e) => setTxCategory(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                  >
                    {(txMode === "SERVICE" ? SERVICE_CATEGORIES : SALE_CATEGORIES).map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>

                {txAmount && !isNaN(parseFloat(txAmount)) && parseFloat(txAmount) > 0 && (
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-300 flex justify-between items-center">
                    <span>
                      Commission estimée ({CommissionEngine.formatCommissionRateDisplay(previewRateForModal)}):
                    </span>
                    <span className="font-bold text-sm text-emerald-400">
                      +{(Math.round(parseFloat(txAmount) * previewRateForModal * 100) / 100).toLocaleString("fr-FR")}{" "}
                      {txCurrency}
                    </span>
                  </div>
                )}

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={isSubmittingTx}
                    onClick={() => setIsTxModalOpen(false)}
                    className="px-4 py-2 bg-slate-800 text-slate-300 rounded-lg text-xs font-bold uppercase"
                  >
                    Annuler
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingTx}
                    className="px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs uppercase rounded-lg disabled:opacity-50"
                  >
                    {isSubmittingTx ? "Enregistrement..." : "Valider"}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* EXPENSE CLAIM MODAL (Phase 3) */}
      <AnimatePresence>
        {isExpenseModalOpen && (
          <div className="fixed inset-0 z-[10001] flex items-center justify-center p-4">
            <div
              className="absolute inset-0 bg-slate-950/70 backdrop-blur-sm"
              onClick={() => !isSubmittingExpense && setIsExpenseModalOpen(false)}
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="relative w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl z-10 space-y-4"
            >
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <h4 className="font-black text-slate-100 uppercase tracking-tight flex items-center gap-2 text-sm">
                  <Receipt className="w-4 h-4 text-cyan-400" />
                  Déclarer une Note de Frais
                </h4>
                <button
                  type="button"
                  disabled={isSubmittingExpense}
                  onClick={() => setIsExpenseModalOpen(false)}
                  className="text-slate-400 hover:text-slate-200"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                    Motif de la Dépense *
                  </label>
                  <input
                    type="text"
                    required
                    value={expDescription}
                    onChange={(e) => setExpDescription(e.target.value)}
                    placeholder="ex: Transport visite client"
                    className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none"
                  />
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                      Montant *
                    </label>
                    <input
                      type="number"
                      required
                      min="0.01"
                      step="any"
                      value={expAmount}
                      onChange={(e) => setExpAmount(e.target.value)}
                      placeholder="1250"
                      className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                      Devise
                    </label>
                    <select
                      value={expCurrency}
                      onChange={(e) => setExpCurrency(e.target.value as "HTG" | "USD")}
                      className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                    >
                      <option value="HTG">HTG</option>
                      <option value="USD">USD</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                      Date dépense
                    </label>
                    <input
                      type="date"
                      value={expDate}
                      onChange={(e) => setExpDate(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                      Catégorie
                    </label>
                    <select
                      value={expCategory}
                      onChange={(e) => setExpCategory(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                    >
                      <option value="Frais Déplacement">Déplacement</option>
                      <option value="Restauration Client">Restauration Client</option>
                      <option value="Fournitures Bureau">Fournitures</option>
                      <option value="Télécom & Internet">Télécom</option>
                      <option value="Autre Frais">Autre</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="text-[10px] font-mono font-bold text-slate-400 uppercase block mb-1">
                    Référence reçu / facture (optionnel)
                  </label>
                  <input
                    type="text"
                    value={expReceiptRef}
                    onChange={(e) => setExpReceiptRef(e.target.value)}
                    placeholder="ex: FAC-2026-089"
                    className="w-full bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-xs text-slate-200 outline-none font-mono"
                  />
                </div>

                <div className="flex flex-wrap justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={isSubmittingExpense}
                    onClick={() => setIsExpenseModalOpen(false)}
                    className="px-3.5 py-2 bg-slate-800 text-slate-300 rounded-lg text-xs font-bold uppercase"
                  >
                    Annuler
                  </button>
                  <button
                    type="button"
                    disabled={isSubmittingExpense}
                    onClick={() => handleSaveExpenseClaim(false)}
                    className="px-3.5 py-2 bg-slate-700 hover:bg-slate-600 text-slate-100 rounded-lg text-xs font-bold uppercase disabled:opacity-50"
                  >
                    Brouillon
                  </button>
                  <button
                    type="button"
                    disabled={isSubmittingExpense}
                    onClick={() => handleSaveExpenseClaim(true)}
                    className="px-4 py-2 bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-black text-xs uppercase rounded-lg disabled:opacity-50"
                  >
                    {isSubmittingExpense ? "Envoi..." : "Soumettre"}
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};
