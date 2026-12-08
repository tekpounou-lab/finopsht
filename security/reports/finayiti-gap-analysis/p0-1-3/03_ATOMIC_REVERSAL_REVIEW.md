# 03 — Revue de contrepassation atomique (`FinancialTransactionContext.executeReversal`)

- **Constat initial :** `B-P1b`
- **Fichier et lignes examinés :** `src/domains/accounting/security/FinancialTransactionContext.ts` (`L1-293`)

---

## 1. Traçage complet du chemin d'exécution (`executeReversal`, `L126-293`)

1. **Pré-validation & Pré-autorisation (`L144-162`) :** vérifie `originalTxId` et `reversalTxId` non vides, puis exécute `BackendAuthorizationService.authorize` (`LEDGER_REVERSE`, `targetBusinessId`, `targetBranchId`).
2. **Phase 1 — Lectures transactionnelles avant toute écriture (`L167-205`) :**
   - `PersistentIdempotencyService.evaluateInTransaction` lit `idempotency_keys/{docId}` (`L169-181`).
   - Si `REPLAY_COMPLETED`, retour immédiat sans écriture (`L183-191`).
   - Lecture de `ledger_transactions/{originalTxId}` (`L193-202`) -> rejet `LEDGER_TX_NOT_FOUND` si absent.
3. **Autorisation contextuelle & Maker-Checker (`L206-227`) :**
   - Si `originalTx` porte `branchId`/`branch_id`, `BackendAuthorizationService.authorize` re-valide la portée succursale + `requireMakerChecker` avec `initiatorUid: originalTx.signerId || originalTx.createdBy`.
   - Sinon, si `requireMakerChecker === true`, valide Maker-Checker.
4. **Validation comptable pure (`L229-236`) :**
   - `AccountingValidator.validateReversalIntent` vérifie appartenance tenant (`FORBIDDEN_TENANT_ACCESS`), statut `POSTED` ou `LOCKED` (`INVALID_REVERSAL_STATUS`), interdit la double contrepassation (`DOUBLE_REVERSAL_FORBIDDEN`), exige `reason`, inverse débit/crédit et produit `reversalEntry` (`status: "POSTED"`, `isImmutable: true`, `isReversal: true`).
5. **Audit HMAC V2 (`L248-263`) :**
   - `FinancialAuditService.buildSignedRecord` calcule la signature HMAC-SHA256 V2 avant écriture ; en cas d'échec (`FORENSIC_SECRET_MISSING`, etc.), la transaction avorte sans aucune écriture.
6. **Phase 2 — Écritures atomiques dans le même `runTransaction` (`L267-282`) :**
   - `transaction.set(reversalRef, reversalEntry)`
   - `transaction.update(originalRef, { status: "REVERSED", reversedAt, reversedBy, reversalTransactionId, updatedAt })`
   - `transaction.set(auditRef, auditEntry)`
   - `PersistentIdempotencyService.markCompletedInTransaction(...)`

**Ordre Firestore :** Aucune lecture Firestore après la première écriture. Aucun effet de bord externe dans le callback `runTransaction`.

---

## 2. Écarts / Limites identifiés

| ID | Description | Scénario d'exploitation potentiel | Gravité | Statut |
|---|---|---|---|---|
| **C-13-1** | `executeReversal` ne lit pas `reversalRef` (`transaction.get(reversalRef)`) avant `transaction.set(reversalRef, reversalEntry)` (`L238-240, L267`). | Si un endpoint P0-2 permettait au client de choisir `reversalTxId`, une collision d'ID avec une écriture existante écraserait le document cible sans `create()` ni vérification d'existence. **Mitigation P0-2 :** générer `reversalTxId` côté serveur ou lire/utiliser `create()` dans la transaction. | **P2** | **PARTIAL** |
| **C-13-2** | `FinancialTransactionContext.execute()` (`L86-93`) ne transmet pas `auditEnv` / `cryptoProvider` à `buildSignedRecord`, contrairement à `executeReversal()` (`L248-263`). | Asymétrie mineure de testabilité/API entre `execute` et `executeReversal`. | **P3** | **PARTIAL** |
| **C-13-3** | Concurrence distribuée multi-instance Vercel : les tests `Promise.allSettled` sur Firestore Emulator local ne prouvent pas le comportement sous contention multi-instances en production Vercel. | Risque de contention ou dépassement de retries Firestore sous forte charge distribuée. | **Info / Gate** | **NOT_VERIFIED** |

---

## 3. Preuves observées

- Lecture complète de `FinancialTransactionContext.ts` (`L1-293`).
- Exécution P0-1.3 de `P01AccountingSecurityFoundations.test.ts` (`B-P1b` : PASS).
- Exécution P0-1.2 sur Firestore Emulator (`e2e-p01-emulator.ts` : PASS local uniquement).
