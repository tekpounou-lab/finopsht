# 07 — MATRICE DE READINESS POUR P0-2 (Audit G)

## 1. Readiness par Composant P0-1

| Composant | Statut Readiness | Conditions d'utilisation en P0-2 |
|---|---|---|
| `BackendAuthorizationService.ts` | **`READY_WITH_LIMITATIONS`** | Toujours passer `targetBranchId` non vide pour les rôles scopés branche (`A-P1`) et `actorStatus` vérifié serveur (`A-P2a`). |
| `AccountingValidator.ts` | **`READY_WITH_LIMITATIONS`** | Toujours passer `req.body` dans `rawClientPayload` (`B-P2`) ; en contrepassation, mettre à jour `originalTx.status = "REVERSED"` dans la même transaction (`B-P1b`). |
| `PersistentIdempotencyService.ts` | **`READY_WITH_LIMITATIONS`** | Vérifier `actor_uid` ou l'inclure dans la clé si l'opération est liée à un utilisateur (`C-P1`). |
| `FinancialTransactionContext.ts` | **`READY`** | Ne pas placer d'effets critiques dans `afterCommit` sans mécanisme de reprise. |
| `FinancialAuditService.ts` | **`READY_WITH_LIMITATIONS`** | S'assurer que `FORENSIC_HMAC_SECRET_V2` est défini en environnement serveur (`E-P1`). |

## 2. Compatibilité avec les Familles de Producteurs Client SDK (Inventaire T2)
- **`DashboardShell.tsx:431` & `LedgerRepository.save/batchSave` :** compatible avec `FinancialTransactionContext` + `AccountingValidator` + `BackendAuthorizationService("LEDGER_WRITE")`.
- **`LedgerRepository.reverseTransaction` :** compatible via `AccountingValidator.validateReversalIntent` + `BackendAuthorizationService("LEDGER_REVERSE")` (ajouter MAJ `originalTx.status = "REVERSED"`).
- **`EmployeeReceivableRepository.ts:145` :** `POST /api/payroll/receivables/approve` existe déjà dans `server.ts:1842` ; migration directe possible.
- **`PayrollRepository.ts:719,801` :** attention aux limites Firestore (500 écritures par transaction/batch) si un cycle paie comporte > 200 employés (découpage par lots ou `sealCycleWithAdmin` déjà existant).
- **`TellerTransactionEngine` / `CashTransferEngine` / `TillSessionEngine` :** compatibles avec les moteurs Admin SDK déjà présents (`ServerTransfer*`, `ServerInternalTransferEngine`, `TillSessionAdminService`).
