# 04 — SPÉCIFICATION DE DURCISSEMENT FIRESTORE RULES (Workstream D)

## Matrice Règles Actuelles → Cibles Proposées

| Collection | Opération | Règle actuelle (`firestore.rules`) | Cible proposée | Risque de régression & Prérequis |
|---|---|---|---|---|
| **`ledger_transactions`** | `get`, `list` | `isSuperAdmin() \|\| isTenantScoped(...)` (`L1453-1454`) | **Inchangée** (lecture tenant préservée) | Aucun |
| **`ledger_transactions`** | `create` | `isNonAuditorTenantMember(...)` (`L1455`) | **`if false;`** (Admin SDK uniquement) | **Élevé si appliqué avant migration** : migrer d'abord `DashboardShell.tsx:431`, `EmployeeReceivableRepository.ts:145`, `PayrollRepository.ts:719,801`, `LedgerRepository.ts` |
| **`ledger_transactions`** | `update` | `isTenantFinanceOrManager(...)` (`L1456`) | **`if false;`** (Admin SDK uniquement ; aucune mutation d'écriture `POSTED`/`LOCKED` côté client) | Migrer `LedgerRepository.reverseTransaction` (`L323`) vers `/api/ledger/entries/:txId/reverse` |
| **`ledger_transactions`** | `delete` | `isSuperAdmin()` (`L1457`) | **`if false;`** (immutabilité GL absolue, même pour SuperAdmin client) | Migrer `batchDeleteTransactions`/`cleanOrphanTransactions` vers Admin SDK |
| **`cash_tills` & `cash_registers`** | `create` | `isTenantAdminOrManager(...)` (`L1262`, `L1273`) | Exiger `request.resource.data.get('balance_cents', 0) == 0` et `status in ['CLOSED', 'LOCKED']` (ou **`if false;`** via `ServerTillProvisioningService`) | Vérifier `CashManagementRepository.saveTill` (`L68`) |
| **`cash_tills` & `cash_registers`** | `update` | `isBranchScopedCashAuthorizedUpdate` (`L1263`, `L1274`) | Bloquer toute mutation client de `balance_cents`, `currency`, `linked_account_code`, `active_session_id` via `!affectedKeys().hasAny([...])` | Migrer les écritures `balance_cents` client legacy vers `/api/cash/*` |
| **`branch_safes`** | `create`, `update`, `delete` | `isTenantAdminOrManager` / `canAdminUpdateSameTenantDoc` (`L1284-1289`) | Créer avec `balance_cents == 0` uniquement ; bloquer `balance_cents` et `currency` en `update` ; `delete` uniquement si `balance_cents == 0` | Vérifier `FundSafeModal` / `CashManagementRepository` |
| **`till_sessions`** | `create`, `update` | `isBranchScopedCashAuthorized` (`L1295-1299`) | Passer en **`if false;`** dès que l'ouverture de session dispose de son endpoint serveur (`/api/cash/sessions/open`), comme `close` et `reopen` | Bloqué par l'absence actuelle de route serveur `openSession` |
