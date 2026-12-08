# 02 — Revue d'idempotence et liaison d'acteur (`PersistentIdempotencyService.ts`)

- **Constat initial :** `C-P1`
- **Fichier et lignes examinés :** `src/domains/accounting/security/PersistentIdempotencyService.ts` (`L1-201`)

---

## 1. Contrôles vérifiés

1. **Vérification d'acteur prioritaire (`L93-98, L114-119`) :**
   - `actorUid` vide ou absent -> rejet `UNAUTHENTICATED`.
   - Dans `evaluateInTransaction`, si un document `idempotency_keys/{docId}` existe et n'est pas expiré, `existing.actor_uid !== params.actorUid.trim()` est évalué **avant** `REPLAY_COMPLETED` (`L132-143`) et **avant** `IN_PROGRESS` (`L144-153`).
   - Rejet avec `FinopsException("IDEMPOTENCY_ACTOR_MISMATCH", ...)`.
2. **Empreinte canonique et périmètre (`L31-63, L120-131`) :**
   - `canonicalize` trie récursivement les clés d'objet et ignore `undefined`, suivi d'un SHA-256 (`computeFingerprint`).
   - `buildDocId` isole par `businessId`, `operation` et hash SHA-256 (24 hex) de `idempotencyKey`.
   - `IDEMPOTENCY_OPERATION_MISMATCH` et `IDEMPOTENCY_PAYLOAD_MISMATCH` empêchent la réutilisation de clé sur un autre contenu.
3. **États `IN_PROGRESS` / `COMPLETED` / retries (`L132-153, L182-200`) :**
   - En cas d'erreur avant commit dans `runTransaction`, le document `idempotency_keys` n'est pas écrit en `COMPLETED`.
   - Un bail `IN_PROGRESS` actif (`nowMs < locked_until_ms`) lève `IDEMPOTENCY_CONCURRENT_IN_PROGRESS`.

---

## 2. Écarts / Limites identifiés

| ID | Description | Scénario d'exploitation potentiel | Gravité | Statut |
|---|---|---|---|---|
| **B-13-1** | `nextRecord.actor_uid` (`L161`) stocke `params.actorUid` brut sans `.trim()`, alors que la comparaison (`L114`) utilise `params.actorUid.trim()`. Si un appelant passait un `actorUid` avec espaces, un replay légitime échouerait en `IDEMPOTENCY_ACTOR_MISMATCH`. | Faux rejet de replay si `actorUid` non normalisé (mitigé par `BackendAuthorizationService` qui retourne `actor.uid.trim()`). | **P3** | **PARTIAL** |
| **B-13-2** | Garde `if (existing.actor_uid && ...)` (`L114`) : si un document legacy ou corrompu contenait `actor_uid: ""`, la comparaison d'acteur serait sautée. | Contournement théorique uniquement si un document `idempotency_keys` sans `actor_uid` existait déjà en base. | **P2** | **PARTIAL** |
| **B-13-3** | `buildDocId` (`L59-60`) remplace `[^a-zA-Z0-9_-]` par `_` pour `safeBiz`/`safeOp`. | Collision théorique de `docId` si deux `businessId` ne diffèrent que par des caractères spéciaux (mitigé par `isInvalidTenantId`). | **P3** | **PASS** (avec réserve) |

---

## 3. Preuves observées

- Lecture complète de `PersistentIdempotencyService.ts` (`L1-201`).
- Exécution P0-1.3 de `P01AccountingSecurityFoundations.test.ts` (`C-P1`: PASS).
- Exécution P0-1.2 sur Firestore Emulator (`e2e-p01-emulator.ts` : rejet `IDEMPOTENCY_ACTOR_MISMATCH` observé).
- Concurrence multi-instance Vercel : **NOT_VERIFIED** localement.
