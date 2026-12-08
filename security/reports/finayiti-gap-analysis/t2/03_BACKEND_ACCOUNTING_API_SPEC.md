# 03 — CONTRAT DES ENDPOINTS COMPTABLES BACKEND (Workstream C — B1)

**Principe :** aucun endpoint générique permettant au client de soumettre librement des débits/crédits arbitraires. Le client soumet une **intention métier** ; le backend résout les comptes, valide les montants/devises/soldes et exécute la transaction Admin SDK.

## 1. Endpoints Proposés pour Remplacer les Producteurs Client SDK

| Producteur Client à Migrer | Endpoint Cible | Méthode | Rôles Autorisés | Contrôles Serveur |
|---|---|---|---|---|
| `EmployeeReceivableRepository.ts:145` | `POST /api/payroll/receivables/approve` *(existant en `server.ts:1842`)* | `POST` | `RECEIVABLE_APPROVE_ROLES` | `authenticateToken`, tenant, Maker-Checker, `runTransaction` + GL |
| `DashboardShell.tsx:431` (`onAddTransaction`) & `LedgerRepository.save/batchSave` | `POST /api/ledger/entries` | `POST` | `OWNER`, `ADMIN`, `MANAGER`, `ACCOUNTANT`, `SUPER_ADMIN` | `authenticateToken`, `branch_id`, validation `ChartOfAccounts`, `amount_cents > 0`, `debit == credit`, `idempotencyKey`, HMAC `forensic_logs` |
| `LedgerRepository.reverseTransaction` (`L320,323`) | `POST /api/ledger/entries/:txId/reverse` | `POST` | `OWNER`, `ADMIN`, `ACCOUNTANT`, `SUPER_ADMIN` | `authenticateToken`, vérifie `status in ['POSTED','LOCKED']`, non déjà `REVERSED`, écriture miroir atomique |
| `LedgerRepository.bulkImportWithAudit` (`L462`) | `POST /api/ledger/bulk-import` | `POST` | `OWNER`, `ADMIN`, `ACCOUNTANT` (approbation Owner si requise) | `authenticateToken`, validation schéma Zod, limite lignes, `idempotencyKey` |
| `PayrollRepository.ts:719,801` (`sealCycleWithBatch`, `rollbackCycleWithBatch`) | `POST /api/payroll/cycles/:cycleId/seal` & `.../rollback` | `POST` | `OWNER`, `ADMIN`, `PAYROLL_MANAGER` | `authenticateToken`, Maker-Checker paie (`canValidateOrSealPayroll`), `runTransaction` |
| `TillSessionEngine` / `TellerTransactionEngine` / `CashTransferEngine` | Routes `/api/cash/*` existantes + `POST /api/cash/transactions` | `POST` | Rôles teller/cash autorisés | `authenticateToken`, `serverEmployeeProfileVerifier`, projection `balance_cents` atomique |

## 2. Pipeline Standard en 5 Couches (par requête)
1. **API de demande métier (`server.ts` / `routes/`) :** `authenticateToken` + extraction `req.user.business_id` + validation Zod du payload métier.
2. **Service de validation :** RBAC, `branch_id`, existence des comptes, devise unique, `amount_cents` entier positif, vérification solde source si décaissement, clé `idempotency_keys`.
3. **Service de comptabilisation (`Admin SDK runTransaction`) :** création `ledger_transactions` (`status: "POSTED"`).
4. **Service de projection (dans la même transaction) :** MAJ atomique de `cash_tills.balance_cents` / `branch_safes.balance_cents` si le compte est un contenant physique.
5. **Service d'audit :** écriture immuable dans `forensic_logs` (`v2_server` HMAC).
