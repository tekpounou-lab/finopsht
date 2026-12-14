# FINOPS ERP — P0 AUDIT REPORT: UNIFIED OPERATIONAL CASHIER WORKSPACE & TRANSACTION ENGINE

**Date:** 2026-12-14  
**Database Scope:** `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`  
**Classification:** P0 — Critical Financial Operations, RBAC & Double-Entry Accounting Integrity  
**Audit Verdict:** **READY FOR VALIDATION** (after remediation verified in `FINOPS_UNIFIED_OPERATIONAL_CASHIER_REMEDIATION_REPORT.md`)

---

## 1. Executive Summary

An architectural and security audit of the FINOPS ERP cashier workspace (`CashConsole.tsx`), the Grand Livre operational modal (`CreateTransactionDialog.tsx`), and the backend cash execution layer (`CashContainerAdminService.ts`, `server.ts`) identified four structural gaps that prevented `JUNIOR_TELLER` users from executing daily till transactions through the unified accounting engine while maintaining strict separation from `OWNER` supervision:

1. **Identity-resolution defect in `CashConsole.canOperateSpecificTill`:** The till assignment check inspected only the `employees` prop (which can be empty for `JUNIOR_TELLER` users who lack the `personnel` module permission) instead of merging `companyEmployees` and email/UID/employeeId aliases. When `till.assigned_teller_id` referenced an employee document ID (`emp_xxx`) while `currentUser.id` was the Firebase UID, `canOperateSpecificTill(till)` returned `false`, hiding both session opening and transaction actions.
2. **Fragmented / bypassed transaction UI:** `CashConsole` bypassed `CreateTransactionDialog` ("Guichet Opérationnel — Nouvelle Transaction") and instead opened a hardcoded 3-button `TellerTransactionModal` (`ENCAISSEMENT`, `DECAISSEMENT`, `FX`) that did not consume the enterprise `TransactionMappingEngine` catalog, RH operational profiles, or server-verified allowed operations.
3. **Missing server-authoritative operational context endpoint:** There was no single server-verified read contract (`GET /api/cash/tills/:tillId/operational-context`) combining verified role/profile, active `till_sessions` state, pending reserved outgoing transfers, available liquidity, and server-filtered catalog operations with read-only resolved accounting previews.
4. **Supervisor closure guard bug & incomplete catalog enforcement on `/api/cash/teller-transactions`:** `<TillSessionModal>` in `CashConsole` only checked `canOperateSpecificTill`, blocking supervisors (`OWNER`, `MANAGER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`) from opening the oversight closure dialog; meanwhile `postTellerCashOperation` did not yet resolve enterprise catalog operation codes server-side, reject direct internal-transfer/clearing postings, validate `till_sessions` status & accounting period lock inside the atomic write, or synchronize `till_sessions` totals atomically.

---

## 2. Architecture Audited

| Layer | Inspected Files | Role in System |
|---|---|---|
| **UI — Ledger Entry Modal** | `src/components/ledger/CreateTransactionDialog.tsx` | Single operational transaction modal with catalog selection, RH profile mapping, and double-entry preview. |
| **UI — Cashier Workspace** | `src/components/cash/CashConsole.tsx`, `src/components/cash/TellerTransactionModal.tsx`, `src/pages/FinanceLedger.tsx` | Till/Safe management, session open/close, transfer payout, statement export, and approval queue. |
| **Client Cash Engine** | `src/domains/cash/services/TellerTransactionEngine.ts` | Client bridge to `/api/cash/*` backend routes using `safeFetchJson` and `clearResilientCache`. |
| **Mapping & Rules** | `src/services/cash/transactionMappingEngine.ts`, `src/domains/cash/services/CashAccountMapping.ts`, `src/domains/cash/services/TillBalanceCalculator.ts`, `src/domains/cash/services/TillStatementService.ts` | Enterprise transaction type catalog (`DEFAULT_SYSTEM_TRANSACTION_TYPES`), dynamic HTG/USD cash account resolution (`1010`/`1020`, FX clearing `1920`), GL balance reconciliation, and authoritative till statements. |
| **RBAC & Operational Profile** | `src/domains/rbac/operationalProfilePolicy.ts`, `src/domains/rbac/ServerOperationalProfileVerifier.ts`, `src/domains/accounting/security/BackendAuthorizationService.ts`, `src/services/PermissionService.ts` | Strict role matrix, branch isolation, Maker-Checker rules, and zero transfer-approval authority for all teller roles including `MASTER_HEAD_TELLER`. |
| **Backend Services & Routes** | `src/domains/cash/services/CashContainerAdminService.ts`, `src/domains/cash/services/ServerInternalTransferEngine.ts`, `src/domains/accounting/security/AccountingValidator.ts`, `src/domains/accounting/security/FinancialTransactionContext.ts`, `server.ts` | Atomic Firestore Admin SDK transactions, double-entry validation, idempotency, forensic HMAC audit signing, and HTTP error mapping. |

---

## 3. Root Cause Matrix

| ID | Severity | Area | Root Cause Found | Security / Functional Impact |
|---|---|---|---|---|
| **AUD-01** | **P0** | `CashConsole.tsx` | `canOperateSpecificTill` matched only `employees` prop (not `companyEmployees`, nor email/UID aliases). | `JUNIOR_TELLER` saw their assigned tills & balances, but all operational buttons disappeared. |
| **AUD-02** | **P0** | `CashConsole.tsx` / `TellerTransactionModal.tsx` | Till card launched legacy 3-button modal instead of unified `CreateTransactionDialog`. | Divergent transaction UX; bypassed catalog governance and RH operational profile filtering. |
| **AUD-03** | **P0** | `CashContainerAdminService.ts` / `server.ts` | No server-authoritative `GET /api/cash/tills/:tillId/operational-context` and no catalog-driven mode on `POST /api/cash/teller-transactions`. | Risk of client-side catalog drift, account code tampering, or posting against closed sessions / closed accounting periods. |
| **AUD-04** | **P1** | `CashConsole.tsx` | `<TillSessionModal>` render guard omitted `canSuperviseCloseTill(selectedTillForSession)`. | Supervisors clicking "Contrôle & Clôture (Supervision)" on an open till could not render the modal. |
| **AUD-05** | **P1** | `CreateTransactionDialog.tsx` | Advanced accounting edit fields were not explicitly restricted to accounting roles when reused in cashier contexts. | Risk of exposing editable debit/credit inputs to non-accounting cashier roles. |
| **AUD-06** | **P1** | `CashContainerAdminService.ts` | `till_sessions` totals (`total_inflows_cents`, `total_outflows_cents`, `expected_closing_cents`) and `accounting_periods` lock check were not atomically coupled into `postTellerCashOperation`. | Potential session closing drift or posting into a closed fiscal month. |

---

## 4. Non-Negotiable Governance Invariants Verified

During the audit, the following existing security invariants were verified and preserved without any weakening:

- **Single Source of Truth & Server-Only Writes:** `firestore.rules` remains untouched; all financial writes (`ledger_transactions`, `teller_transactions`, `cash_tills`, `till_sessions`, `internal_transfers`) remain strictly server-side via Firebase Admin SDK (`FinancialTransactionContext.execute`).
- **`OWNER` Separation:** `OWNER` supervises tills, manages configuration, accesses the Grand Livre (`LEDGER` mode), and approves internal transfers (subject to Maker-Checker), but NEVER auto-becomes a `TELLER` and is hard-blocked (`FORBIDDEN_ROLE`) from opening sessions or posting counter transactions on employee tills.
- **`MASTER_HEAD_TELLER` & `HEAD_TELLER` Transfer Approval Ban:** Verified across `operationalProfilePolicy.ts`, `PermissionService.ts`, `ServerInternalTransferEngine.ts`, and `ApprovalQueueWidget.tsx` — NO teller role can approve or reject internal transfers.
- **Maker-Checker Integrity:** Initiators cannot approve their own internal transfers (`MAKER_CHECKER_VIOLATION`), and internal transfer/clearing codes (`1910`, `2910`) cannot bypass approval via the teller counter endpoint.
- **Accounting Validator Hardening:** `AccountingValidator.validateLedgerIntent` hard-rejects client injection of `status` (`CLIENT_STATUS_INJECTION_FORBIDDEN`), `date` (`CLIENT_DATE_INJECTION_FORBIDDEN`), and immutable system fields (`CLIENT_SYSTEM_FIELD_FORBIDDEN`).
