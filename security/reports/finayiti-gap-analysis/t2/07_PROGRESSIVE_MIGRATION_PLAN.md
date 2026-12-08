# 07 — PLAN DE MIGRATION PROGRESSIVE SANS INTERRUPTION (Workstream G)

## Étape 1 — Observation (Double Lecture, 0 Écriture)
- **Préconditions :** déploiement d'un service/script de lecture seule `TillBalanceReconciliationService`.
- **Actions :** calculer le solde théorique GL (`opening_balance_cents + POSTED|LOCKED inflows - outflows`) par contenant et comparer à `cash_tills.balance_cents` / `branch_safes.balance_cents`. Journaliser les écarts dans `forensic_logs`.
- **Critères de sortie :** 0 écart non expliqué sur les environnements de test ; inventaire complet des écarts historiques s'il en existe.
- **Stop-gate :** toute dérive inexpliquée bloque l'Étape 3 jusqu'à régularisation comptable approuvée.

## Étape 2 — Backend Propriétaire (Endpoints B1 + Migration Client)
- **Préconditions :** Étape 1 validée.
- **Actions :** implémenter les endpoints `/api/ledger/*`, `/api/payroll/cycles/:id/seal`, `/api/cash/transactions` ; migrer `DashboardShell.tsx:431`, `EmployeeReceivableRepository.ts:145`, `PayrollRepository.ts:719,801`, `LedgerRepository.ts`, `TillSessionEngine.ts`, `TransferIntakeEngine.ts`, `TransferPayoutEngine.ts`.
- **Rollback :** conservation temporaire de la rétrocompatibilité des règles pendant la bascule UI/client.

## Étape 3 — Verrouillage Firestore Rules
- **Préconditions :** 100 % des producteurs client migrés et validés sur `demo-finopsht-emulator`.
- **Actions :** appliquer les règles cibles (`04_FIRESTORE_RULES_TARGET_SPEC.md`) bloquant `balance_cents` et `ledger_transactions` côté client ; exécuter la suite P0 complète sur émulateur.
- **Rollback :** redéploiement immédiat de `firestore.rules` du commit précédent via `firebase deploy --only firestore:ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a:rules --project finopsht`.

## Étape 4 — Stabilisation & Réconciliation Continue
- **Actions :** exécuter la réconciliation automatique à chaque clôture + job quotidien, contrôler les performances de lecture et valider les rapports financiers (`FinanceLedger`, `TillStatement`).
