# 03 — MODULE C : `PersistentIdempotencyService`

- **Statut :** `IMPLEMENTED` / `TESTED`
- **Fichier :** `src/domains/accounting/security/PersistentIdempotencyService.ts` (`L1-L157`)
- **Collection Firestore :** `idempotency_keys` (`idem_${businessId}_${operation}_${sha256(key).slice(0,24)}`).
- **Empreinte canonique (`computeFingerprint` L49-L52) :** SHA-256 sur JSON trié récursivement par clés.
- **Comportement dans `runTransaction()` (`evaluateInTransaction` L66-L139) :**
  - Première exécution : `action: "PROCEED"`, enregistre `IN_PROGRESS` avec `locked_until_ms` (lease 60s) et `expires_at_ms` (TTL 24h).
  - Rejeu `COMPLETED` + même empreinte : `action: "REPLAY_COMPLETED"` avec restitution du `cachedResult` (0 ré-écriture).
  - Rejeu avec empreinte différente : `IDEMPOTENCY_PAYLOAD_MISMATCH` ; autre opération : `IDEMPOTENCY_OPERATION_MISMATCH`.
  - Concurrence active (`nowMs < locked_until_ms`) : `IDEMPOTENCY_CONCURRENT_IN_PROGRESS`.
  - Reprise après expiration de lease (`nowMs >= locked_until_ms`) ou expiration TTL : `action: "PROCEED"`.
  - Aucun `Set`/`Map` en mémoire utilisé pour le verrouillage distribué.
