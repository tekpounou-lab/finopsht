# 03 — AUDIT C : `PersistentIdempotencyService.ts`

- **Fichier :** `src/domains/accounting/security/PersistentIdempotencyService.ts` (`L1-L157`)
- **Verdict composant :** **`READY_WITH_LIMITATIONS`**

## 1. Contrôles Vérifiés (`PASS`)
- Clé isolée par `businessId` + `operation` + `sha256(key)` (`buildDocId` `L54-L59`) : aucune collision inter-tenant possible.
- Canonicalisation récursive triée par clés (`canonicalize` `L27-L42`) + empreinte SHA-256 (`L49-L52`).
- Rejeu `COMPLETED` retourne `REPLAY_COMPLETED` avec `cachedResult` ; payload différent rejeté (`IDEMPOTENCY_PAYLOAD_MISMATCH`) ; opération différente rejetée (`IDEMPOTENCY_OPERATION_MISMATCH`).
- Aucun `Set`/`Map` en mémoire.

## 2. Constats & Limitations
| ID | Gravité | Lignes | Preuve & Impact | Statut |
|---|---|---|---|---|
| **C-P1** | **P1** | `L54-L59`, `L92-L120` | `buildDocId` n'inclut pas `actorUid` et `evaluateInTransaction` ne vérifie pas `existing.actor_uid === params.actorUid` lors du rejeu : un second utilisateur du même tenant connaissant la `idempotencyKey` et le payload d'un premier utilisateur recevrait le `cachedResult` du premier. | `PARTIAL` |
| **C-P2** | **P2** | `L135` | `expires_at_ms` est stocké en millisecondes (`number`) et non en `Timestamp` Firestore (incompatible avec les politiques natives Firestore TTL sans conversion). | `PARTIAL` |
| **C-INFO** | **INFO** | `L125-L138` | Dans `FinancialTransactionContext`, `IN_PROGRESS` et `COMPLETED` sont écrits dans la même transaction atomique (pas de lease orphelin possible via ce flux). | `PASS` |
