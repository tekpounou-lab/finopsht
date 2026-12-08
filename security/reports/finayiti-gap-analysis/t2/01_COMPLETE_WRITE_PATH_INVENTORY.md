# 01 — INVENTAIRE EXHAUSTIF DES POINTS D'ÉCRITURE (Workstream A)

## 1. Points d'Écriture `cash_tills` / `branch_safes` (`balance_cents`) — 9 fichiers, 14 fonctions, 18 points

| ID | Fichier & Lignes | Fonction | SDK | Collection | Opération | Contrôles |
|---|---|---|---|---|---|---|
| **WP-B01** | `ServerInternalTransferEngine.ts:741` | `approveTransfer` | Admin SDK | `cash_tills` | `transaction.set` (`balance_cents - amount`) | `authenticateToken`, `SUPERVISOR_TRANSFER_ROLES`, Maker-Checker, `idempotency_keys` |
| **WP-B02** | `ServerInternalTransferEngine.ts:748` | `approveTransfer` | Admin SDK | `branch_safes` | `transaction.set` (`balance_cents - amount`) | Idem |
| **WP-B03** | `ServerInternalTransferEngine.ts:757` | `approveTransfer` | Admin SDK | `cash_tills` | `transaction.set` (`balance_cents + amount`) | Idem |
| **WP-B04** | `ServerInternalTransferEngine.ts:764` | `approveTransfer` | Admin SDK | `branch_safes` | `transaction.set` (`balance_cents + amount`) | Idem |
| **WP-B05** | `ServerTransferIntakeEngine.ts:363` | `executeIntake` | Admin SDK | `cash_tills` | `transaction.set/update` (`balance_cents + amount`) | `authenticateToken`, rôle teller, HMAC |
| **WP-B06** | `ServerTransferPayoutEngine.ts:345` | `executePayout` | Admin SDK | `cash_tills` | `transaction.set/update` (`balance_cents - amount`) | `authenticateToken`, rôle teller, `payout_idempotency_locks` |
| **WP-B07** | `TillSessionAdminService.ts:164` (`TillSessionDomain.ts:798`) | `closeSession` | Admin SDK | `cash_tills` | `transaction.set/update` (`balance_cents: actualClosingCents`) | `authenticateToken`, `ALLOWED_CLOSURE_ROLES`, `evaluateTillClosure` |
| **WP-B08** | `ServerTillProvisioningService.ts:510,542` | `provisionBranchSafes` | Admin SDK | `branch_safes` | `transaction.set` (init `balance_cents: 0`) | `authenticateToken`, `TILL_PROVISIONING_AUTHORIZED_ROLES` |
| **WP-B09** | `ServerTillProvisioningService.ts:602` | `provisionCashTill` | Admin SDK | `cash_tills` | `transaction.set` (init `balance_cents: 0`) | Idem |
| **WP-B10** | `CashManagementRepository.ts:68` | `saveTill` | Client SDK | `cash_tills` | `setDoc` | `firestore.rules:1262-1266` (**AUCUNE protection `balance_cents`**) |
| **WP-B11** | `CashManagementRepository.ts:79` | `updateTill` | Client SDK | `cash_tills` | `updateDoc` | `isBranchScopedCashAuthorizedUpdate` (**AUCUNE protection `balance_cents`**) |
| **WP-B12** | `CashManagementRepository.ts:130` | `saveSafe` | Client SDK | `branch_safes` | `setDoc` | `isTenantAdminOrManager` (**AUCUNE protection `balance_cents`**) |
| **WP-B13** | `CashManagementRepository.ts:141` | `updateSafe` | Client SDK | `branch_safes` | `updateDoc` | `canAdminUpdateSameTenantDoc` (**AUCUNE protection `balance_cents`**) |
| **WP-B14** | `CashManagementRepository.ts:218` | `assignTillToTeller` / MAJ till | Client SDK | `cash_tills` | `updateDoc` | `isBranchScopedCashAuthorizedUpdate` |
| **WP-B15** | `CashTransferEngine.ts:684,697,708,715` | `executeTransfer` | Client SDK | `cash_tills`, `branch_safes` | `transaction.set/update` | Legacy client (bloqué sur `internal_transfers`, pas sur `cash_tills`) |
| **WP-B16** | `TellerTransactionEngine.ts:475,477` | `postTransaction` | Client SDK | `cash_tills` | `transaction.set/update` | Legacy client (`teller_transactions` bloqué `if false`) |
| **WP-B17** | `TillSessionEngine.ts:386,486` | `closeSession` / `reopenSession` | Client SDK | `cash_tills` | `transaction.set/update` | Client SDK legacy |
| **WP-B18** | `TillSessionEngine.ts:544` | `restoreTillSnapshot` (rollback) | Client SDK | `cash_tills` | `setDoc` | Client SDK legacy |

## 2. Points d'Écriture `ledger_transactions` — 11 fichiers, 19 fonctions, 21 points

| ID | Fichier & Lignes | Fonction | SDK | Opération | Contrôles |
|---|---|---|---|---|---|
| **WP-L01** | `ServerInternalTransferEngine.ts:892` | `approveTransfer` | Admin SDK | `transaction.set` (`gl_xfer_${id}`) | `authenticateToken`, `SUPERVISOR_TRANSFER_ROLES`, Maker-Checker |
| **WP-L02** | `ServerTransferIntakeEngine.ts:157` | `executeIntake` | Admin SDK | `transaction.set` | `authenticateToken`, teller, HMAC |
| **WP-L03** | `ServerTransferPayoutEngine.ts:394` | `executePayout` | Admin SDK | `transaction.set` | `authenticateToken`, teller, `payout_idempotency_locks` |
| **WP-L04** | `TillSessionAdminService.ts:172` | `closeSession` | Admin SDK | `transaction.set` (`2910` variance) | `authenticateToken`, `ALLOWED_CLOSURE_ROLES` |
| **WP-L05** | `server.ts:1908` | `POST /api/payroll/receivables/approve` | Admin SDK | `transaction.set` | `authenticateToken`, `RECEIVABLE_APPROVE_ROLES` |
| **WP-L06** | `server.ts:2009` | `POST /api/payroll/receivables/repayment` | Admin SDK | `transaction.set` | `authenticateToken`, `RECEIVABLE_REPAYMENT_ROLES` |
| **WP-L07** | `PayrollRepository.ts:659` | `sealCycleWithAdmin` | Admin SDK | `batch.set` | Admin SDK serveur |
| **WP-L08** | `PayrollRepository.ts:719` | `sealCycleWithBatch` | Client SDK | `batch.set` | `firestore.rules:1455` (`isNonAuditorTenantMember`) |
| **WP-L09** | `PayrollRepository.ts:801` | `rollbackCycleWithBatch` | Client SDK | `batch.set` | `firestore.rules:1455` |
| **WP-L10** | `LedgerRepository.ts:237` | `save` | Client SDK | `transaction.set` | `LedgerSanitizer` + `validateLedgerForeignKeys` (JS) |
| **WP-L11** | `LedgerRepository.ts:320` | `reverseTransaction` (reversal) | Client SDK | `transaction.set` | Idem |
| **WP-L12** | `LedgerRepository.ts:323` | `reverseTransaction` (original) | Client SDK | `transaction.update` | `firestore.rules:1456` |
| **WP-L13** | `LedgerRepository.ts:392` | `batchSave` | Client SDK | `batch.set` | JS validation uniquement |
| **WP-L14** | `LedgerRepository.ts:462` | `bulkImportWithAudit` | Client SDK | `batch.set` | JS validation uniquement |
| **WP-L15** | `LedgerRepository.ts:505` | `batchDeleteTransactions` | Client SDK | `batch.delete` | `firestore.rules:1457` (`isSuperAdmin` uniquement) |
| **WP-L16** | `LedgerRepository.ts:552` | `cleanOrphanTransactions` | Client SDK | `batch.delete` | `firestore.rules:1457` |
| **WP-L17** | `EmployeeReceivableRepository.ts:145` | `approveProposal` | Client SDK | `setDoc` (doublon client de `WP-L05`) | `firestore.rules:1455` |
| **WP-L18** | `DashboardShell.tsx:431` | `onAddTransaction` (UI Paie) | Client SDK | `setDoc` direct depuis composant UI | `firestore.rules:1455` |
| **WP-L19** | `TillSessionEngine.ts:395` | `closeSession` | Client SDK | `transaction.set` (legacy) | Client SDK |
| **WP-L20** | `TransferIntakeEngine.ts:93` | `executeIntake` | Client SDK | `transaction.set` (legacy) | Client SDK |
| **WP-L21** | `TransferPayoutEngine.ts:366` | `executePayout` | Client SDK | `transaction.set` (legacy) | Client SDK |
