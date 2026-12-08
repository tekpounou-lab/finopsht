# 04 — AUDIT D : `FinancialTransactionContext.ts`

- **Fichier :** `src/domains/accounting/security/FinancialTransactionContext.ts` (`L1-L97`)
- **Verdict composant :** **`READY`** *(avec documentation explicite de `afterCommit`)*

## 1. Contrôles Vérifiés (`PASS`)
- **Atomicité réelle :** `evaluateInTransaction` (lecture idempotence) et `prepareReads` s'exécutent strictement **avant** `validateAndWrite`, `auditRef` et `markCompletedInTransaction` (`L51-L82`).
- **Impossibilité d'état partiel :** en cas d'exception avant ou pendant `validateAndWrite`, `runTransaction()` annule tout (aucune clé `COMPLETED`, aucune écriture GL, aucune projection, aucun audit `SUCCESS`).
- **Protection contre double callback :** `afterCommit` (`L88-L90`) s'exécute **après** `runTransaction()` et uniquement si `!replayed`.

## 2. Constats & Limitations
| ID | Gravité | Lignes | Preuve & Impact | Statut |
|---|---|---|---|---|
| **D-P2** | **P2** | `L88-L90` | `afterCommit` n'est pas atomique avec la transaction Firestore : si un effet secondaire externe échoue après le commit, la transaction reste `COMPLETED` et un rejeu HTTP ne ré-exécutera pas `afterCommit` (prévoir outbox si critique). | `PARTIAL` |
