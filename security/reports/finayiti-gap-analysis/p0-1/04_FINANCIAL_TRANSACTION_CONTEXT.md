# 04 — MODULE D : `FinancialTransactionContext`

- **Statut :** `IMPLEMENTED` / `TESTED`
- **Fichier :** `src/domains/accounting/security/FinancialTransactionContext.ts` (`L1-L97`)
- **Garanties (`execute` L39-L96) :**
  1. Autorisation serveur préalable (`BackendAuthorizationService.authorize`).
  2. À l'intérieur d'`adminDb.runTransaction()` : **toutes les lectures avant toutes les écritures** (`PersistentIdempotencyService.evaluateInTransaction` → `prepareReads` → `validateAndWrite` → `FinancialAuditService.buildSignedRecord` → `forensic_logs` + `markCompletedInTransaction`).
  3. Sur rejeu `REPLAY_COMPLETED` : sortie immédiate sans écriture ni ré-exécution de `afterCommit`.
  4. Effets secondaires (`afterCommit`) exécutés **uniquement** après commit réussi de la transaction Firestore (jamais dans la boucle de retry Firestore).
