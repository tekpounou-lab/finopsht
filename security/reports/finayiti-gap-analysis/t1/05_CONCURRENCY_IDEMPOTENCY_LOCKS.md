# 05 — CONCURRENCE, IDEMPOTENCE & VERROUS TRANSACTIONNELS

## 1. Mécanismes Existants
- **`ServerInternalTransferEngine.ts` :**
  - Exécution dans `firestore.runTransaction()` (lectures préalables puis écritures atomiques sur source, destination, transfert et écriture GL `gl_xfer_${id}`).
  - Revalidation du solde disponible à l'intérieur de la transaction (`L710-725`) avant débit/crédit.
  - Verrou d'idempotence serveur dans Firestore (`idempotency_keys`).
- **`ServerTransferPayoutEngine.ts` :**
  - Transaction atomique Firestore + collection dédiée `payout_idempotency_locks` (`firestore.rules:1321`).
- **`TillSessionDomain.ts` (`L129-140`) & `TillSessionAdminService.ts` :**
  - `activeTillLocks = new Set<string>()` (verrou en mémoire Node.js) pour `evaluateTillClosure` / `evaluateTillReopen`.

## 2. Risques Identifiés

| Risque | Statut | Preuve | Impact |
|---|---|---|---|
| **Verrou perdu entre deux instances serverless Vercel** | **CONFIRMED** | `activeTillLocks` est un `Set<string>` en mémoire (`TillSessionDomain.ts:129`), non partagé entre lambdas Vercel | Deux clôtures/réouvertures simultanées sur deux instances peuvent passer `activeTillLocks` ; seule la transaction Firestore sur `till_sessions/{id}` sérialise l'écriture finale |
| **Double transfert / double approbation** | **NOT_REPRODUCED** (Admin SDK) | `runTransaction` + vérification `status === "PENDING_APPROVAL"` + `idempotency_keys` dans `ServerInternalTransferEngine` | Bloqué côté serveur |
| **Dépassement de solde par concurrence** | **NOT_REPRODUCED** (Admin SDK) / **POSSIBLE** (Client) | `runTransaction` sérialise les lectures/écritures sur `cash_tills/{id}` et `branch_safes/{id}` côté Admin SDK | Sûr tant que toutes les mutations passent par Admin SDK |
| **Mise à jour partielle** | **NOT_REPRODUCED** (Admin SDK) | `transaction.set` atomique multi-documents | Sûr côté Admin SDK |
