export type CurrencyCode = "HTG" | "USD";

export interface CashTill {
  id: string; // e.g. till_branch1_01
  business_id: string;
  branch_id: string;
  branch_name?: string;
  department_id?: string;
  department_name?: string;
  name: string; // e.g. "TILL-HTG-001 - Marie Dupont"
  code?: string; // Standardized till code (e.g. TILL-HTG-001)
  type?: "TILL";
  assigned_teller_id?: string;
  assigned_teller_name?: string;
  currency: CurrencyCode;
  balance_cents: number;
  linked_account_code?: string; // Mandatory accounting mapping, e.g. "1010" for HTG, "1020" for USD
  linked_account_name?: string; // e.g. "Caisse HTG Guichet"
  status: "OPEN" | "CLOSED" | "CLOSURE_REQUESTED" | "LOCKED";
  active_session_id?: string;
  created_by?: string;
  created_at: string;
  updated_at: string;
}

export interface BranchSafe {
  id: string; // e.g. safe_branch1_htg
  business_id: string;
  branch_id: string;
  branch_name?: string;
  department_id?: string;
  department_name?: string;
  name: string; // e.g. "SAFE-HTG-01 (Coffre Principal HTG)"
  code?: string; // Standardized safe code (e.g. SAFE-HTG-01)
  type?: "SAFE";
  safe_level?: "MAIN_SAFE" | "BRANCH_SAFE";
  manager_id?: string;
  manager_name?: string;
  currency: CurrencyCode;
  balance_cents: number;
  linked_account_code?: string; // e.g. "1010" / "1015" for HTG, "1020" / "1025" for USD
  linked_account_name?: string;
  min_limit_cents: number;
  max_limit_cents: number;
  status?: "ACTIVE" | "LOCKED" | "SUSPENDED";
  created_by?: string;
  created_at?: string;
  updated_at: string;
}

export interface DenominationBreakdown {
  // HTG: 1000, 500, 250, 100, 50, 25, 10, 5
  // USD: 100, 50, 20, 10, 5, 2, 1
  [key: string]: number; // count of each note/coin
}

export type TillSessionStatus =
  | "ACTIVE"
  | "CLOSURE_REQUESTED"
  | "PENDING_APPROVAL"
  | "CLOSED_MATCHED"
  | "CLOSED_DISCREPANCY"
  | "CLOSED"
  | "REOPENED";

export interface TillSession {
  id: string; // e.g. sess_till1_20261016
  business_id: string;
  branch_id?: string;
  till_id: string;
  till_name?: string;
  teller_id?: string;
  teller_name?: string;
  operator_id?: string;
  operator_name?: string;
  currency?: CurrencyCode;
  business_date?: string; // YYYY-MM-DD
  opened_at: string;
  closed_at?: string;
  opening_balance_cents: number;
  current_balance_cents?: number;
  
  // SSOT Calculated Financial Totals from Authoritative Transactions & Transfers
  total_inflows_cents?: number;
  total_outflows_cents?: number;
  expected_closing_cents?: number;
  actual_closing_cents?: number;
  discrepancy_cents?: number; // (actual - expected)
  variance_type?: "ZERO" | "OVERAGE" | "SHORTAGE";
  
  denomination_breakdown?: DenominationBreakdown;
  status: TillSessionStatus;
  notes?: string;
  
  // Variance accounting
  variance_ledger_tx_id?: string;
  variance_account_code?: string; // "1910" (overage) or "2910" (shortage)
  variance_tolerance_cents?: number;
  exceeds_tolerance?: boolean;
  remitted_safe_id?: string;
  remittance_transfer_id?: string;
  remittance_amount_cents?: number;
  remittance_status?: "PENDING_RECEIPT" | "ACCEPTED" | "REJECTED";
  
  // Supervisor Approval
  closure_requested_at?: string;
  closure_approver_id?: string;
  closure_approver_name?: string;
  closure_approved_at?: string;
  
  // Reopening Audit Trail (Section 20)
  reopened_at?: string;
  reopened_by_id?: string;
  reopened_by_name?: string;
  reopen_approver_id?: string;
  reopen_approver_name?: string;
  reopen_reason?: string;
  previous_session_id?: string;
  reopened_from_session_id?: string;
}

export type TellerTransactionType =
  | "DEPOSIT"            // Dépôt cash client (Cash In)
  | "WITHDRAWAL"         // Retrait cash client (Cash Out)
  | "SALE"               // Vente comptant (Cash In)
  | "SERVICE"            // Prestation de service (Cash In)
  | "FX_EXCHANGE"        // Achat / Vente de devises
  | "MONEY_TRANSFER_IN"  // Envoi transfert (Cash In)
  | "MONEY_TRANSFER_OUT" // Paiement transfert (Cash Out)
  | "OPERATING_EXPENSE"; // Dépense courante guichet (Cash Out)

export interface TellerTransaction {
  id: string; // e.g. tx_teller_20261026_001
  business_id: string;
  branch_id: string;
  till_id: string;
  session_id: string;
  operator_id: string;
  operator_name: string;
  business_date: string; // YYYY-MM-DD
  transaction_type_code: string; // e.g. "1001", "2001", "80001"
  transaction_type_name: string;
  flow_behavior: 1 | -1 | 0; // 1 = Cash In (Debit till), -1 = Cash Out (Credit till)
  
  // Currencies & Amounts
  currency: CurrencyCode; // Nominal currency received/handled in this till
  amount_cents: number;   // Amount in till currency
  
  // FX details (when customer transacts cross-currency)
  is_cross_currency?: boolean;
  target_currency?: CurrencyCode;
  target_amount_cents?: number;
  exchange_rate_type?: string; // e.g. "ACHAT_CLIENT", "VENTE_CLIENT", "ACHAT_ENVOIE", "VENTE_ENVOIE", "LOCAL", "BRH"
  applied_exchange_rate?: number; // Frozen historical rate
  htg_equivalent_cents?: number;  // Canonical local currency equivalent
  
  // Accounting linkage
  debit_account_code: string;
  debit_account_name: string;
  credit_account_code: string;
  credit_account_name: string;
  ledger_transaction_id: string; // Reference to General Ledger entry
  
  // Customer & Audit details
  customer_name?: string;
  customer_phone?: string;
  customer_id_document?: string;
  notes?: string;
  idempotency_key?: string;
  status: "POSTED" | "VOIDED";
  created_at: string;
}

export type TillStatementSourceFilter =
  | "ALL"
  | "TELLER_TRANSACTION"
  | "INTERNAL_TRANSFER"
  | "VARIANCE";

export interface TillStatementMovement {
  id: string;
  date: string;
  businessDate?: string; // YYYY-MM-DD in America/Port-au-Prince
  type: "OPENING" | "TRANSACTION" | "STT" | "TTS" | "TTT" | "VARIANCE" | "CLOSING";
  code?: string; // Structured code: TTX_IN, TTX_OUT, STT, TTS, TTT_IN, TTT_OUT, VARIANCE_OVERAGE_1910, VARIANCE_SHORTAGE_2910
  sourceType?: "TELLER_TRANSACTION" | "INTERNAL_TRANSFER" | "VARIANCE" | "OPENING" | "CLOSING";
  description: string;
  referenceId: string;
  inflow_cents: number;
  outflow_cents: number;
  running_balance_cents: number;
  currency: CurrencyCode;
  operatorName: string;
  glAccountDebit?: string;
  glAccountCredit?: string;
}

export interface TillStatementPeriodComparison {
  previousStartDate: string;
  previousEndDate: string;
  previousInflowsCents: number;
  previousOutflowsCents: number;
  previousNetCents: number;
  previousMovementCount: number;
  inflowsDeltaCents: number;
  outflowsDeltaCents: number;
  netDeltaCents: number;
}

export interface TillStatement {
  tillId: string;
  tillName: string;
  currency: CurrencyCode;
  timezone?: string; // America/Port-au-Prince
  startDate: string;
  endDate: string;
  sourceFilter?: TillStatementSourceFilter;
  openingBalanceCents: number;
  totalInflowsCents: number;
  totalOutflowsCents: number;
  closingBalanceCents: number;
  /** Authoritative full-GL closing balance unaffected by any display source filter. */
  fullLedgerClosingBalanceCents?: number;
  pendingReservedCents?: number;
  availableBalanceCents?: number;
  // Aliases for compatibility
  opening_balance_cents?: number;
  total_inflows_cents?: number;
  total_outflows_cents?: number;
  closing_balance_cents?: number;
  // Pagination metadata (supports >1,000 rows deterministically)
  page?: number;
  pageSize?: number;
  totalMovements?: number;
  filteredMovementsCount?: number;
  totalPages?: number;
  hasMore?: boolean;
  nextCursor?: string | null;
  periodComparison?: TillStatementPeriodComparison;
  movements: TillStatementMovement[];
}

export type TransferSourceType = "TILL" | "SAFE" | "BANK" | "EQUITY_INJECTION";
export type TransferDestinationType = "TILL" | "SAFE" | "BANK";

export type InternalTransferReceiptStatus =
  | "NOT_REQUIRED"
  | "PENDING_RECEIPT"
  | "CONFIRMED"
  | "REFUSED"
  | "RESOLVED";

export interface InternalTransferReceiptEvent {
  event_type: "EXECUTED_AWAITING_RECEIPT" | "RECEIPT_CONFIRMED" | "RECEIPT_REFUSED" | "REFUSAL_RESOLVED";
  actor_id: string;
  actor_name: string;
  actor_role?: string;
  timestamp: string;
  reason?: string;
  resolution_action?: "REVERSAL_TRANSFER_CREATED" | "RECONCILED_WITH_SUPERVISOR";
  resolution_reference?: string;
}

export type InternalTransferStatus =
  | "DRAFT"
  | "PENDING_APPROVAL"
  | "PENDING_RECEIPT"
  | "APPROVED"
  | "EXECUTED"
  | "ACCEPTED"
  | "REJECTED"
  | "CANCELLED"
  | "FAILED"
  | "EXPIRED";

export interface InternalTransferLifecycleEvent {
  from_status: InternalTransferStatus | "NONE";
  to_status: InternalTransferStatus;
  event_type:
    | "TRANSFER_CREATED"
    | "TRANSFER_SUBMITTED"
    | "TRANSFER_ACCEPTED"
    | "TRANSFER_REJECTED"
    | "TRANSFER_CANCELLED"
    | "TRANSFER_APPROVED"
    | "TRANSFER_EXECUTED"
    | "TRANSFER_FAILED"
    | "TRANSFER_EXPIRED"
    | "SUPERVISED_RESOLUTION";
  actor_id: string;
  actor_name: string;
  actor_role?: string;
  timestamp: string;
  reason?: string;
  reference?: string;
}

export interface InternalTransfer {
  id: string; // e.g. trf_20261016_001
  /** Human-readable unique transfer reference, e.g. TRF-20261221-AB12CD */
  reference?: string;
  business_id: string;
  /** Primary branch identifier (compatibility field; equals source_branch_id when source is a branch container, otherwise destination_branch_id). */
  branch_id: string;
  /** Server-resolved branch of the source container (or fallback to destination_branch_id for external sources like BANK / EQUITY_INJECTION). */
  source_branch_id?: string;
  /** Server-resolved branch of the destination container (or fallback to source_branch_id for external destinations like BANK). */
  destination_branch_id?: string;
  source_type: TransferSourceType;
  source_id: string;
  source_name: string;
  destination_type: TransferDestinationType;
  destination_id: string;
  destination_name: string;
  amount_cents: number;
  currency: CurrencyCode;
  /** Accounting / destination-acceptance lifecycle status. */
  status: InternalTransferStatus;
  /** Workflow mode separating Gate 23 destination-acceptance transfers from legacy Maker-Checker transfers. */
  workflow_mode?: "DESTINATION_ACCEPTANCE" | "LEGACY_MAKER_CHECKER";
  /** Destination responsible identity resolved server-side at submission time. */
  destination_owner_id?: string | null;
  destination_owner_name?: string | null;
  /** Reservation tracking on source container while awaiting destination decision. */
  source_reserved_cents?: number;
  reservation_status?: "NONE" | "RESERVED" | "SETTLED" | "RELEASED";
  expires_at?: string | null;
  initiator_id: string;
  initiator_name: string;
  initiator_role?: string;
  approver_id?: string;
  approver_name?: string;
  executed_by_id?: string;
  executed_by_name?: string;
  accepted_by_id?: string;
  accepted_by_name?: string;
  accepted_by_role?: string;
  accepted_at?: string;
  rejected_by_id?: string;
  rejected_by_name?: string;
  rejected_by_role?: string;
  rejected_at?: string;
  rejection_reason?: string;
  cancelled_by_id?: string;
  cancelled_by_name?: string;
  cancelled_by_role?: string;
  cancelled_at?: string;
  cancellation_reason?: string;
  description: string;
  created_at: string;
  approved_at?: string;
  executed_at?: string;
  lifecycle_history?: InternalTransferLifecycleEvent[];
  // Physical receipt workflow (legacy SAFE -> TILL post-execution step)
  receipt_status?: InternalTransferReceiptStatus;
  receipt_confirmed_by_id?: string;
  receipt_confirmed_by_name?: string;
  receipt_confirmed_at?: string;
  receipt_notes?: string;
  receipt_refused_by_id?: string;
  receipt_refused_by_name?: string;
  receipt_refused_at?: string;
  receipt_refusal_reason?: string;
  receipt_resolved_by_id?: string;
  receipt_resolved_by_name?: string;
  receipt_resolved_at?: string;
  receipt_resolution_action?: "REVERSAL_TRANSFER_CREATED" | "RECONCILED_WITH_SUPERVISOR";
  receipt_resolution_notes?: string;
  receipt_resolution_reference?: string;
  receipt_history?: InternalTransferReceiptEvent[];
  // Direct link with Chart of Accounts (Plan Comptable) & General Ledger (GL)
  debit_account_code?: string;
  debit_account_name?: string;
  credit_account_code?: string;
  credit_account_name?: string;
  bank_reference?: string;
  gl_transaction_id?: string;
  closure_session_id?: string;
  funding_category?: "BANK_WITHDRAWAL" | "INTER_SAFE" | "OWNER_INJECTION" | "TILL_RELIEF";
}

export type CustomerTransferStatus = "READY_FOR_PAYOUT" | "PAID" | "CANCELLED" | "EXPIRED";

export interface CustomerTransfer {
  id: string; // UUID
  business_id: string;
  branch_id: string;
  reference: string; // Searchable unique reference, e.g. "TRF-12345678"
  
  // Sender Details
  sender_name: string;
  sender_phone?: string;
  sender_country?: string;
  
  // Beneficiary Details
  beneficiary_name: string;
  beneficiary_phone?: string;
  beneficiary_id_document?: string; // Required at payout
  
  // Financial Details
  amount_cents: number;
  currency: CurrencyCode;
  
  status: CustomerTransferStatus;
  
  // Audit Trail
  created_at: string;
  updated_at: string;
  paid_at?: string;
  paid_by_id?: string; // Teller ID
  paid_by_name?: string;
  paid_at_till_id?: string;
  paid_at_session_id?: string;
  payout_tx_id?: string; // Reference to TellerTransaction
  
  notes?: string;
}

export interface CashierAllowedOperation {
  id: string;
  code: string;
  name: string;
  category: string;
  behavior: 1 | -1 | 0;
  currency: "HTG" | "USD" | "ALL";
  description?: string;
  resolvedDebitAccountCode: string;
  resolvedDebitAccountName: string;
  resolvedCreditAccountCode: string;
  resolvedCreditAccountName: string;
  requiresExchangeRate?: boolean;
}

export interface TillOperationalContextRecentTx {
  id: string;
  createdAt: string;
  businessDate: string;
  transactionTypeCode?: string;
  transactionTypeName?: string;
  description: string;
  amountCents: number;
  currency: CurrencyCode;
  flowBehavior: 1 | -1;
  ledgerTransactionId?: string;
}

export interface TillOperationalContext {
  businessId: string;
  actorUid: string;
  employeeId: string | null;
  employeeName: string;
  effectiveRole: string;
  operationalProfile: "teller" | "vendeur" | "polyvalent" | null;
  businessDate: string;
  till: {
    id: string;
    name: string;
    currency: CurrencyCode;
    branchId: string;
    departmentId?: string | null;
    status: CashTill["status"];
    linkedAccountCode: string;
    balanceCents: number;
    pendingReservedCents: number;
    availableBalanceCents: number;
    assignedTellerId: string | null;
    assignedTellerName: string | null;
  };
  session: {
    id: string;
    status: TillSessionStatus;
    openedAt: string;
    businessDate: string;
    openingBalanceCents: number;
    totalInflowsCents: number;
    totalOutflowsCents: number;
    expectedClosingCents: number;
  } | null;
  canCreateTransaction: boolean;
  blockCode: string | null;
  blockReason: string | null;
  allowedOperations: CashierAllowedOperation[];
  permissions: {
    canSwitchProfile: false;
    canEditAccounts: false;
    canSelectTill: false;
    canSelectCurrency: false;
    canInitiateTransfers: boolean;
    canApproveTransfers: boolean;
    canSuperviseTill: boolean;
    isReadOnly: boolean;
  };
  recentTransactions: TillOperationalContextRecentTx[];
  pendingTransfersCount: number;
}

export interface UnifiedCashierTransactionResult {
  replayed: boolean;
  transactionId: string;
  ledgerTransactionId: string;
  newBalanceCents: number;
  availableBalanceCents?: number;
  debitAccountCode?: string;
  creditAccountCode?: string;
  flowBehavior?: 1 | -1;
  currency?: CurrencyCode;
  sessionId?: string;
  transactionTypeCode?: string;
  transactionTypeName?: string;
  businessReference?: string;
  postedAt?: string;
}

