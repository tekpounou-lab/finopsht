# 07 — STRATÉGIE DE MIGRATION & ROLLBACK (SANS EXÉCUTION)

## 1. Préservation de l'Existant
- Aucune modification du schéma des documents historiques `cash_tills`, `branch_safes`, `till_sessions`, `ledger_transactions`.
- Tous les soldes existants (`balance_cents`) et écritures validées (`POSTED`/`LOCKED`) sont conservés intacts.

## 2. Stratégie en 4 Étapes Sans Interruption

1. **Étape 1 — Audit & Double Lecture en Mode Observation (0 écriture) :**
   - Ajouter un script/job lecture seule comparant pour chaque `cash_till` et `branch_safe` : `balance_cents` stocké vs solde reconstitué (`opening_balance_cents + inflows - outflows` et écritures `ledger_transactions` `POSTED`/`LOCKED` liées par `till_id` / `linked_account_code`).
   - Identifier et apurer toute divergence historique éventuelle avant verrouillage.
2. **Étape 2 — Migration des 4 Producteurs Client `ledger_transactions` :**
   - Basculer `DashboardShell.tsx:431`, `EmployeeReceivableRepository.ts:145`, `PayrollRepository.ts:719,801` et `LedgerRepository` vers des endpoints Express Admin SDK authentifiés (`authenticateToken` + RBAC + `validateLedgerForeignKeys`).
3. **Étape 3 — Durcissement Progressif `firestore.rules` (Testé sur Émulateur) :**
   - Phase 3a : Interdire `balance_cents != 0` à la création et interdire toute modification client de `balance_cents` sur `cash_tills`, `cash_registers`, `branch_safes`.
   - Phase 3b : Interdire la modification/suppression d'écritures `POSTED`/`LOCKED` sur `ledger_transactions`, puis passer `ledger_transactions` à `allow create, update, delete: if false;` après bascule complète des producteurs client.
4. **Étape 4 — Plan de Rollback :**
   - Chaque phase est isolée dans un commit Git distinct ; en cas de régression détectée sur un flux légitime, rollback immédiat de `firestore.rules` via `firebase deploy --only firestore:ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a:rules --project finopsht` sur le commit précédent.
