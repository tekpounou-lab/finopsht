# 01 — CARTOGRAPHIE DES CHEMINS D'ÉCRITURE `balance_cents`

## 1. Nature du Champ `balance_cents`
- `CashTill.balance_cents` (`src/types/cashManagement.ts:16`) et `BranchSafe.balance_cents` (`L39`) sont des entiers en centimes stockés directement dans `cash_tills` et `branch_safes`.
- À la clôture, `TillSessionDomain.ts:652` vérifie `till.balance_cents !== expectedClosingCents` (reconstitué depuis `opening_balance_cents + total_inflows_cents - total_outflows_cents`), puis écrit `balance_cents: actualClosingCents` (`L798`).

## 2. Inventaire Exhaustif des Chemins de Mutation

| ID | Fichier & Lignes | Fonction | SDK | Collection | Opération | Déclencheur | Auth & RBAC | Tenant (`business_id`) | Écriture GL associée | Atomicité | Risque |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **BC-01** | `ServerInternalTransferEngine.ts:738,745,754,761` | `approveTransfer` | Admin SDK | `cash_tills`, `branch_safes` | `transaction.set(..., { merge: true })` | `POST /api/cash/transfers/internal/:id/approve` | `authenticateToken` + `SUPERVISOR_TRANSFER_ROLES` + Maker-Checker | Vérifié | Oui (`gl_xfer_${id}` dans `ledger_transactions`) | Transaction Firestore + `idempotency_keys` | Faible |
| **BC-02** | `ServerTransferIntakeEngine.ts:363` | `executeIntake` | Admin SDK | `cash_tills` | `transaction.set/update` | `POST /api/cash/transfers/intake` | `authenticateToken` + rôle teller | Vérifié | Oui (`teller_transactions` + GL) | Transaction Firestore | Faible |
| **BC-03** | `ServerTransferPayoutEngine.ts:345` | `executePayout` | Admin SDK | `cash_tills` | `transaction.set/update` | `POST /api/cash/transfers/payout` | `authenticateToken` + rôle teller | Vérifié | Oui (`teller_transactions` + GL) | Transaction Firestore + `payout_idempotency_locks` | Faible |
| **BC-04** | `TellerTransactionEngine.ts:475,477` | `postTransaction` | Client SDK | `cash_tills` | Mutation mémoire + transaction client | Opération guichet client | Client + `firestore.rules` | Vérifié | Oui (`teller_transactions` / GL) | Transaction client | Moyen (dépend des règles client) |
| **BC-05** | `CashTransferEngine.ts:684,697,708,715` | `executeTransfer` | Client SDK | `cash_tills`, `branch_safes` | Mutation client | Legacy client transfer | Bloqué si `internal_transfers` est `if false`, mais `cash_tills`/`branch_safes` restent ouverts | Vérifié côté app | Oui | Transaction client | Moyen |
| **BC-06** | `TillSessionDomain.ts:798` (via `TillSessionAdminService` / `TillSessionEngine`) | `evaluateTillClosure` | Admin SDK (via `/api/cash/sessions/close`) & Client | `cash_tills` | `balance_cents: actualClosingCents` | Clôture de caisse | `authenticateToken` + `ALLOWED_CLOSURE_ROLES` | Vérifié | Oui (`2910` si écart != 0) | Transaction + `activeTillLocks` | Moyen (verrou mémoire si client) |
| **BC-07** | **Contournement direct Client SDK** (`firestore.rules:1263,1285`) | `updateDoc` / `setDoc` direct | Client SDK | `cash_tills`, `branch_safes` | `update` / `create` | Client malveillant authentifié | `isBranchScopedCashAuthorizedUpdate` (toute branche) / `isTenantAdminOrManager` | Vérifié | **AUCUNE** | N/A | **CRITICAL** |

## 3. Scénarios de Dérive Statique (Évaluation)
- **Écriture directe `balance_cents` sans GL :** **CONFIRMED** (via BC-07, `firestore.rules:1262-1288`).
- **Écriture GL sans MAJ `balance_cents` :** **CONFIRMED** (via `ledger_transactions` `allow create` client à `L1455`).
- **Double MAJ / rejeu :** **NOT_REPRODUCED** sur `ServerInternalTransferEngine` / `ServerTransferPayoutEngine` (protégés par `idempotency_keys` / `payout_idempotency_locks`), **POSSIBLE** sur les chemins client sans clé d'idempotence serveur.
- **Échec partiel :** **NOT_REPRODUCED** sur les moteurs Admin SDK (`runTransaction` atomique).
- **Concurrence serverless :** **POSSIBLE** sur les chemins utilisant uniquement `activeTillLocks` en mémoire sans verrou Firestore.
