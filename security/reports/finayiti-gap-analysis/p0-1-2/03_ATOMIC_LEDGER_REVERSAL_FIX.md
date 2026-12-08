# 03 — Remédiation B-P1b : Contrepassation atomique du Grand Livre (`FinancialTransactionContext.ts`)

## 1. Problème identifié (P0-1.1)

`AccountingValidator.validateReversalIntent` validait la construction de l'écriture inverse, mais aucun orchestrateur transactionnel dédié ne garantissait la mise à jour atomique de l'écriture d'origine (`status: "REVERSED"`) dans la même transaction Firestore que la création de l'écriture de contrepassation, ouvrant un risque de double contrepassation concurrente.

## 2. Correction implémentée

Ajout de `FinancialTransactionContext.executeReversal(...)` dans `src/domains/accounting/security/FinancialTransactionContext.ts` :

1. **Autorisation & Maker-Checker** : appel à `BackendAuthorizationService.authorize` pour l'opération `LEDGER_REVERSE` (avec `targetBranchId` et `requireMakerChecker` supportés).
2. **Idempotence atomique** : évaluation dans `adminDb.runTransaction` via `PersistentIdempotencyService.evaluateInTransaction` (`REPLAY_COMPLETED` si même acteur & même payload).
3. **Lecture préalable avant écriture** : lecture de `ledger_transactions/{originalTxId}` dans la transaction, vérification d'existence et d'appartenance au tenant (`REVERSAL_TENANT_MISMATCH` si différent).
4. **Validation métier** : `AccountingValidator.validateReversalIntent` vérifie `status === "POSTED" || "LOCKED"` (sinon `INVALID_REVERSAL_STATUS`), bloque la double contrepassation (`DOUBLE_REVERSAL_FORBIDDEN`), inverse débit/crédit et génère l'écriture `POSTED` immuable.
5. **Écriture atomique unique** :
   - Création de `ledger_transactions/{reversalTxId}` (`status: "POSTED"`, `isReversal: true`).
   - Mise à jour de `ledger_transactions/{originalTxId}` (`status: "REVERSED"`, `reversedAt`, `reversedBy`, `reversalTransactionId`, `updatedAt`).
   - Écriture du log `forensic_logs` signé HMAC-SHA256 V2 via `FinancialAuditService.buildSignedRecord`.
   - Marquage `COMPLETED` de la clé d'idempotence.

## 3. Preuves de test

- Tests unitaires (`P01AccountingSecurityFoundations.test.ts` — `B-P1b`) : PASS (contrepassation valide, replay idempotent, blocage double contrepassation, blocage cross-tenant, blocage rôle non autorisé, Maker-Checker).
- Test d'intégration Émulateur Firestore (`e2e-p01-emulator.ts`) : PASS (`Promise.allSettled` de deux contrepassations concurrentes avec clés distinctes -> exactement 1 succès et 1 rejet `INVALID_REVERSAL_STATUS`, `originalTx.status === "REVERSED"`, écriture inverse `POSTED` avec comptes 4010/1010 inversés, log `forensic_logs` HMAC V2 de 64 caractères hexadécimaux).
