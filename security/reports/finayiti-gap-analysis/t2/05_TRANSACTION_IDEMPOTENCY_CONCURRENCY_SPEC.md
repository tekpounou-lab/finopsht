# 05 — SPÉCIFICATION TRANSACTIONS, IDEMPOTENCE & CONCURRENCE (Workstream E)

## 1. Modèle de Verrouillage Persistant Compatible Firestore + Vercel Serverless
- **Problème confirmé :** `activeTillLocks = new Set<string>()` (`TillSessionDomain.ts:129`) est local à une instance Node.js et inefficace entre lambdas Vercel concurrentes.
- **Solution sans Redis ni PostgreSQL (`RECOMMENDED`) :**
  1. **Exécution systématique dans `adminDb.runTransaction()` :** Firestore fournit un verrouillage optimiste sérialisable sur tout document lu (`transaction.get`) puis écrit (`transaction.set/update`). Deux requêtes concurrentes sur `cash_tills/{tillId}` ou `till_sessions/{sessionId}` sont automatiquement sérialisées/réessayées par Firestore.
  2. **Documents d'idempotence persistants (`idempotency_keys/{businessId}_{operation}_{key}`) :**
     - Structure : `{ status: "IN_PROGRESS" | "COMPLETED" | "FAILED", correlationId, resultSummary, createdAt, expiresAt }` (avec TTL Firestore pour nettoyage).
     - Lecture de la clé **à l'intérieur** de `runTransaction()` avant toute mutation financière : si `COMPLETED`, retourner le résultat mis en cache (0 double écriture) ; si `IN_PROGRESS` récent (< 60s), rejeter avec `409 CONCURRENT_OPERATION_IN_PROGRESS`.
  3. **Remplacement d'`activeTillLocks` :** supprimer la dépendance à `activeTillLocks` pour la sûreté distribuée et s'appuyer sur `till_sessions/{sessionId}` + `cash_tills/{tillId}` + `idempotency_keys/{key}` lus en début de transaction Firestore.

## 2. Garantie des 6 Invariants
1. **Pas de double comptabilisation :** ID déterministe (`gl_xfer_${transferId}`, `gl_close_${sessionId}`) + `idempotency_keys` lus en transaction.
2. **Rejet sans effet de bord :** toute validation échoue avant `transaction.set`/`update`.
3. **Trace vérifiable :** écriture `ledger_transactions` + `forensic_logs` liées par `correlationId`.
4. **Pas de dépassement de solde :** lecture de `balance_cents` dans `runTransaction()` juste avant soustraction.
5. **Pas de double clôture :** vérification `session.status === "ACTIVE"` dans `runTransaction()`.
6. **Reprise après timeout :** si la transaction a commité, la clé `idempotency_keys` est `COMPLETED` ; le rejeu retourne le résultat sans ré-exécuter.
