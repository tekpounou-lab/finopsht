# 08 — LIMITATIONS & PROCHAINE PHASE (P0-2)

## 1. Limitations de P0-1 (Attendues et Conformes au Périmètre)
- Les 13 points d'écriture Client SDK `ledger_transactions` et les 9 points d'écriture Client SDK `balance_cents` inventoriés en T2 restent actifs jusqu'à leur migration en P0-2 / P0-3.
- `firestore.rules` autorise encore temporairement les écritures client existantes jusqu'à P0-4.
- `activeTillLocks` dans `TillSessionDomain.ts` reste en place jusqu'à P0-5.

## 2. Éléments Reportés à P0-2 (En Attente d'Autorisation)
1. Création des endpoints Express sécurisés (`POST /api/ledger/entries`, `POST /api/ledger/entries/:txId/reverse`, `POST /api/ledger/bulk-import`, `POST /api/payroll/cycles/:cycleId/seal` & `.../rollback`) s'appuyant sur les 5 modules P0-1.
2. Migration de `DashboardShell.tsx:431`, `EmployeeReceivableRepository.ts:145`, `LedgerRepository.ts` et `PayrollRepository.ts:719,801` vers ces endpoints backend.
