# 08 — SPÉCIFICATION DES TESTS P0 SUR ÉMULATEUR (Workstream H)

- **Environnement cible exclusif :** `demo-finopsht-emulator` (Auth `127.0.0.1:9099`, Firestore `127.0.0.1:8088`, `FINOPS_EMULATOR_ONLY=true`).

| ID | Préconditions (synthétiques) | Action | Résultat attendu | Invariant / Risque |
|---|---|---|---|---|
| **P0-E2E-01** | `cash_tills/till_1` (`balance_cents: 10000`, `HTG`), teller authentifié | Client SDK `updateDoc({ balance_cents: 999999 })` | `PERMISSION_DENIED` | Protection `balance_cents` |
| **P0-E2E-02** | Utilisateur `EMPLOYEE` ou `JUNIOR_TELLER` | Client SDK `setDoc(doc(db, "ledger_transactions", "tx_1"), ...)` | `PERMISSION_DENIED` | Blocage écriture GL client |
| **P0-E2E-03** | `ledger_transactions/tx_posted` (`status: "POSTED"`) | Client SDK `updateDoc` par `OWNER` / `MANAGER` | `PERMISSION_DENIED` | Immutabilité GL |
| **P0-E2E-04** | Utilisateur `ACCOUNTANT` | `POST /api/ledger/entries` avec `debit_amount_cents != credit_amount_cents` ou `amount_cents <= 0` | HTTP `400` | Équilibre double entrée |
| **P0-E2E-05** | Acteur tenant `biz_A` | `POST /api/ledger/entries` ou transfert ciblant `biz_B` | HTTP `403` | Isolation multi-tenant |
| **P0-E2E-06** | Caisse `HTG` (`till_htg`) | `POST /api/cash/transfers/internal/request` en `USD` vers `till_htg` | HTTP `400` / rejet devise | Isolation mono-devise |
| **P0-E2E-07** | Transfert `PENDING_APPROVAL` | 2 appels `POST .../approve` avec même `idempotencyKey` | 1 seule écriture `gl_xfer_*`, `balance_cents` débité 1 fois | Idempotence |
| **P0-E2E-08** | Caisse avec `balance_cents: 10000` | 2 requêtes concurrentes `Promise.all` de retrait `8000` chacune | 1 réussit (`balance_cents: 2000`), 1 échoue (`INSUFFICIENT_FUNDS`) | Concurrence sans solde négatif |
| **P0-E2E-09** | Écriture `POSTED` (`tx_orig`) | `POST /api/ledger/entries/tx_orig/reverse` | Nouvelle écriture miroir créée, `tx_orig` passe `REVERSED` sans altérer ses montants | Contrepassation immuable |
| **P0-E2E-10** | Suite d'opérations guichet + STT + TTS + clôture | Recalcul GL vs `cash_tills.balance_cents` | `projection === gl_sum` (écart `0`) | Invariant A2 |
| **P0-E2E-11** | `MASTER_HEAD_TELLER` / `HEAD_TELLER` / initiateur | `POST /api/cash/transfers/internal/:id/approve` | HTTP `403 FORBIDDEN_ROLE` / `MAKER_CHECKER_VIOLATION` | Politique RBAC P2 |
