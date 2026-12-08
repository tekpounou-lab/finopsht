# 06 — AUDIT F : COUVERTURE & QUALITÉ DES TESTS

## 1. Typologie Réelle des Tests Exécutés
- **Tests unitaires (mock mémoire) :** `src/tests/unit/security/P01AccountingSecurityFoundations.test.ts` (13 tests) — vérifie la logique des 5 services sur `createInMemoryFirestoreMock()`.
- **Tests RBAC existants :** `RbacStep1PermissionMatrices.test.ts` (18 tests) & `RbacStep3MasterHeadTellerSecurity.test.ts` (35 tests).
- **Test Emulator Firestore (`demo-finopsht-emulator`) :** `scratch/e2e-p01-emulator.ts` — exécute `Promise.all([execOnce(), execOnce()])` contre Firestore Emulator (`127.0.0.1:8088`).

## 2. Limites & Tests Non Réalisés (`F-P3`)
- `createInMemoryFirestoreMock()` ne simule pas la contention optimiste multi-instance de Firestore.
- `Promise.all` dans `e2e-p01-emulator.ts` prouve la sérialisation de deux transactions simultanées sur l'émulateur local, **pas** la concurrence distribuée multi-régions/multi-lambdas Vercel en Production.
- Non testés dans P0-1 : `LEDGER_REVERSE` via `FinancialTransactionContext`, collision `idempotencyKey` entre deux utilisateurs distincts du même tenant (`C-P1`), et `assertBranchScope` sans `targetBranchId` (`A-P1`).
