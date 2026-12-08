# 10 — ARCHITECTURE CIBLE PROPOSÉE (COMPATIBLE FINOPS / FIREBASE)

**Principe directeur :** Conserver **Cloud Firestore + Firebase Admin SDK + Express** (aucune migration PostgreSQL/RPC). Réutiliser et étendre les moteurs transactionnels et politiques RBAC existants.

| Couche | Réutiliser tel quel | Étendre | Créer |
|---|---|---|---|
| **Modèles de données** | `CashTill`, `BranchSafe`, `TillSession`, `InternalTransfer`, `TellerTransaction`, `LedgerTransaction` | Ajouter `max_limit_cents` sur `CashTill` ; `safe_scope: "BRANCH" \| "MAIN"` sur `BranchSafe` ; `discrepancy_threshold_cents` dans settings | Type/collection ou sous-statut `till_opening_requests` (ou statut `OPENING_REQUESTED` sur `TillSession`) |
| **Services métier** | `ServerInternalTransferEngine`, `ServerTransferIntakeEngine`, `ServerTransferPayoutEngine`, `TillSessionDomain` | Ajouter support `MAIN_SAFE` (`STS` central) ; contrepassation atomique d'un transfert exécuté ; calcul réconcilié GL | `TillOpeningService` (`requestOpening`, `approveOpening`), `EodAutoClosureService` |
| **Transactions Firestore** | `runTransaction` + `idempotency_keys` Admin SDK | Remplacer tout verrou purement mémoire (`activeTillLocks`) par verrous transactionnels Firestore pour le multi-instance | — |
| **API Backend (`server.ts` / `routes/`)** | `/api/cash/sessions/close`, `/reopen`, `/api/cash/transfers/internal/*` | Ajouter validation `max_limit_cents` et seuil `discrepancy_threshold` | `POST /api/cash/sessions/open-request`, `POST /api/cash/sessions/open-approve`, `GET /api/cash/statements/:containerId` |
| **Autorisations RBAC** | Politique P2 stricte (`operationalProfilePolicy.ts` : **aucun teller n'approuve de transfert**) | Conserver `HEAD_TELLER` sur ouverture/clôture branche uniquement ; `MANAGER`/`OWNER`/`ADMIN` sur transferts & réouvertures | — |
| **Firestore Rules** | Verrouillage `internal_transfers`, `teller_transactions`, `customer_transfers`, `forensic_logs` (`if false`) | Bloquer `allow create` client sur `ledger_transactions` pour écritures critiques ; interdire modification client de `balance_cents` sur `cash_tills` et `branch_safes` | — |
| **Grand Livre** | `CashAccountMapping` (`1010/1020/1015/1025/1910/2910`) | Ventiler analytiquement `2910-HTG` / `2910-USD` si requis sans modifier `1910` | Job/endpoint de réconciliation GL ↔ `balance_cents` |
| **Reporting & Audit** | `forensic_logs` (`v2_server` HMAC), `TillStatement` types | Implémenter générateur complet `TillStatement` + `SafeStatement` + N vs N-1 + export PDF/CSV + vue soldes `1910/2910` | `DailyClosures` consolidé |
| **Fuseau horaire** | Horodatage ISO UTC serveur | Option UTC-5 fixe (`-5h`) dans `dateUtils.ts` pour les bornes journalières Haïti | — |
