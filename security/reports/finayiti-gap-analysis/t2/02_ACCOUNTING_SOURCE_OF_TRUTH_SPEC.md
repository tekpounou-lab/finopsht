# 02 — SPÉCIFICATION DE LA SOURCE DE VÉRITÉ COMPTABLE (Workstream B — A2)

## 1. Conventions Comptables Existantes (`CONFIRMED`)
1. **Journal comptable officiel :** collection `ledger_transactions` (`src/types.ts:429-509`).
2. **Statuts effectifs :** `status in ["POSTED", "LOCKED"]` (les écritures `"PENDING"` ne sont pas comptabilisées ; `"REVERSED"` marque une écriture annulée par une écriture miroir `isReversal: true` avec `referenceTransactionId`).
3. **Représentation Débit / Crédit :** document unique portant `debit_account_code`, `credit_account_code`, `amount_cents` (> 0, entier), `debit_amount_cents`, `credit_amount_cents`, `currency: "HTG" | "USD"`.
4. **Convention de signe :** pour un compte d'actif de trésorerie (`1010`, `1020`, `1015`, `1025`), un **débit** sur le compte du contenant augmente le solde (`+amount_cents`), un **crédit** le diminue (`-amount_cents`).
5. **Association Caisse ↔ GL :** `CashTill.linked_account_code` (`1010`/`1020`), `BranchSafe.linked_account_code` (`1015`/`1025`), et `LedgerTransaction.till_id` / `till_session_id`.
6. **Séparation des devises :** stricte (`currency: "HTG" | "USD"` par contenant et par écriture).

## 2. Architecture A2 — Projection Contrôlée (`RECOMMENDED`)
- **Source de vérité :** `ledger_transactions` (`status in ["POSTED", "LOCKED"]`).
- **Projection :** `cash_tills.balance_cents` et `branch_safes.balance_cents` deviennent des projections en lecture seule côté client, mises à jour **atomiquement** par le backend Admin SDK dans la même `runTransaction` que l'écriture `ledger_transactions`.
- **Invariant fondamental :**
  Pour tout contenant `C` (`till_id` ou `safe_id`), devise `D`, et tenant `B` :
  `C.balance_cents == opening_balance_cents(C) + SUM(inflows_cents(POSTED|LOCKED)) - SUM(outflows_cents(POSTED|LOCKED))`
  (où chaque écriture liée à `C` crédite ou débite `C` exactement une fois, y compris les écritures `isReversal: true` qui inversent débit et crédit).
- **Reconstruction & Réconciliation :** un service serveur dédié (`TillBalanceReconciliationService`) recalcule la somme des écritures `POSTED`/`LOCKED` par contenant et compare à `balance_cents`, journalisant toute divergence dans `forensic_logs` sans jamais écraser silencieusement le GL.
