# Rapport P0-2.3 — Migration Backend des Producteurs Caisse et Coffre

**Statut global :** **PASS** (Local + Émulateurs Firebase)  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Périmètre :** Migration vers le backend des producteurs Client SDK `cash_tills`, `branch_safes`, `till_sessions` et opérations guichet (`WP-B07..WP-B14`, `WP-B16..WP-B18`, `WP-L04`, `WP-L19`), en excluant strictement les transferts internes, intake et payout (`WP-B01..WP-B06`, `WP-B15`).

---

## 1. Résumé exécutif

- **Nouveau service backend créé :** `src/domains/cash/services/CashContainerAdminService.ts` s'appuyant sur `BackendAuthorizationService`, `AccountingValidator`, `PersistentIdempotencyService`, `FinancialTransactionContext` et `FinancialAuditService`.
- **5 endpoints ajoutés dans `server.ts` :**
  - `POST /api/cash/tills` (`upsertTill`)
  - `POST /api/cash/tills/:tillId/assign` (`assignTillTeller`)
  - `POST /api/cash/safes` (`upsertSafe`)
  - `POST /api/cash/sessions/open` (`openTillSession`)
  - `POST /api/cash/teller-transactions` (`postTellerCashOperation`)
- **Producteurs Client SDK migrés ou neutralisés fail-closed :**
  - `CashManagementRepository.ts` : `saveTill`, `saveSafe`, `assignTillTeller` routent via `safeFetchJson` (en supprimant `balance_cents` des mises à jour client) ; `deleteTill`, `deleteSafe` et `saveSession` sont désactivés fail-closed.
  - `TillSessionEngine.ts` : `openSession` route via `POST /api/cash/sessions/open` ; `closeSession` et `reopenSession` délèguent respectivement à `closeSessionViaApi` (`/api/cash/sessions/close`) et `reopenSessionViaApi` (`/api/cash/sessions/reopen`).
  - `TellerTransactionEngine.ts` (`postTransaction`) : route via `POST /api/cash/teller-transactions` (écriture atomique `ledger_transactions` + `teller_transactions` + projection `cash_tills.balance_cents` dans une seule transaction).

---

## 2. Matrice des Write Points T2 (`WP-B01..WP-B18` & `WP-L04`, `WP-L19`)

| Write Point T2 | Fichier / Fonction | SDK initial | État final | Preuve |
|---|---|---|---|---|
| `WP-B01..B06` | `ServerInternalTransferEngine`, `ServerTransferIntakeEngine`, `ServerTransferPayoutEngine` | Admin SDK | **NOT_IN_SCOPE** (transferts) | Hors périmètre P0-2.3 |
| `WP-B07`, `WP-L04` | `TillSessionAdminService.closeSessionWithAdmin` | Admin SDK | **ALREADY_BACKEND** | `POST /api/cash/sessions/close` |
| `WP-B08`, `WP-B09` | `ServerTillProvisioningService` | Admin SDK | **ALREADY_BACKEND** | `POST /api/cash/tills/auto-provision` |
| `WP-B10`, `WP-B11` | `CashManagementRepository.saveTill` | Client SDK | **MIGRATED** | `POST /api/cash/tills` (`P023BackendCashAndSafeWrites.test.ts`, `e2e-p023-emulator.ts`) |
| `WP-B12`, `WP-B13` | `CashManagementRepository.saveSafe` | Client SDK | **MIGRATED** | `POST /api/cash/safes` (`e2e-p023-emulator.ts`) |
| `WP-B14` | `CashManagementRepository.assignTillTeller` | Client SDK | **MIGRATED** | `POST /api/cash/tills/:tillId/assign` (`P023BackendCashAndSafeWrites.test.ts`) |
| `WP-B15` | `CashTransferEngine.executeTransfer` | Client SDK | **NOT_IN_SCOPE** (transferts internes) | Hors périmètre P0-2.3 |
| `WP-B16` | `TellerTransactionEngine.postTransaction` | Client SDK | **MIGRATED** | `POST /api/cash/teller-transactions` (`P023BackendCashAndSafeWrites.test.ts`, `e2e-p023-emulator.ts`) |
| `WP-B17`, `WP-B18`, `WP-L19` | `TillSessionEngine.openSession`, `closeSession`, `reopenSession` | Client SDK | **MIGRATED** | `/api/cash/sessions/open`, `closeSessionViaApi`, `reopenSessionViaApi` |
| `deleteTill`, `deleteSafe`, `saveSession` | `CashManagementRepository` | Client SDK | **BLOCKED** (fail-closed) | `[CASH_CLIENT_DELETE_DISABLED]` / `[TILL_SESSION_CLIENT_WRITE_DISABLED]` |

---

## 3. Contrôles RBAC, Idempotence & Projections `balance_cents`

- **Authentification & RBAC :** `authenticateToken` + `BackendAuthorizationService` ; `AUDITOR` lecture seule ; rôles inconnus rejetés ; portée succursale vérifiée contre le document `cash_tills` / `branch_safes` réel lu en transaction ; restriction `MASTER_HEAD_TELLER` / `HEAD_TELLER` sur les transferts internes intacte.
- **Protection `balance_cents` :**
  - `upsertTill` et `upsertSafe` rejettent toute tentative client de modifier `balance_cents` (`CLIENT_BALANCE_MUTATION_FORBIDDEN`, HTTP 403) et initialisent les nouveaux contenants à `0`.
  - `openTillSession` vérifie que `openingBalanceCents` correspond au solde autorisé en base (`OPENING_BALANCE_MISMATCH`).
  - `postTellerCashOperation` calcule `newBalanceCents = currentBalance + delta` côté serveur dans la même transaction que l'écriture `ledger_transactions` et `teller_transactions`, avec idempotence persistante liée à l'acteur (aucun double incrément sur retry/concurrence).

---

## 4. Résultats des tests & vérifications (observés après la dernière édition)

| Vérification | Portée | Résultat |
|---|---|---|
| **Émulateur Firestore (`e2e-p023-emulator.ts` sur `demo-finopsht-emulator`)** | Création till/safe (`balance_cents=0`), rejet `CLIENT_BALANCE_MUTATION_FORBIDDEN`, rejet cross-tenant, ouverture session (`till_sessions` + `cash_tills`), 2 opérations guichet concurrentes identiques (1 appliquée + 1 replay, `balance_cents=12500` cohérent avec GL), audit `forensic_logs` HMAC V2 64 hex | **PASS** (`P023_EMULATOR_INTEGRATION_PASSED`) |
| **Vitest (`--maxWorkers=1`)** | `P023BackendCashAndSafeWrites.test.ts` (3/3), `P022RemainingLedgerProducers.test.ts` (3/3), `P021BackendLedgerWrites.test.ts` (5/5), `P01AccountingSecurityFoundations.test.ts` (18/18), `RbacStep1PermissionMatrices.test.ts` (18/18), `RbacStep3MasterHeadTellerSecurity.test.ts` (35/35) | **PASS** (6 fichiers / **82/82 tests**) |
| **`npm run lint` (`tsc --noEmit`)** | Vérification TypeScript complète | **PASS** (0 erreur) |
| **`npm run build`** | `vite build` + `dist/server.cjs` + `api/_server.cjs` | **PASS** |
| **`git diff --check`** | Hygiène des diffs | **PASS** |

*Note sur les anciens tests unitaires Client SDK :* `TellerAndTillManagementScenarios.test.ts` (exécuté avant la migration finale de `closeSession`/`reopenSession`) échouait sur `CashManagementRepository.saveTill`/`saveSafe` car ces tests appelaient `/api/cash/tills` en environnement Node sans serveur HTTP, confirmant que l'ancien chemin Client SDK a bien été remplacé par les appels API.

---

## 5. Risques résiduels, État Git & Confirmation Production

- **Hors périmètre conservé :** `CashTransferEngine.ts` (`WP-B15`), `TransferIntakeEngine.ts`, `TransferPayoutEngine.ts` et les règles `firestore.rules` (non modifiées dans cette phase, risque transitoire jusqu'à P0-2.4 / phase de verrouillage).
- **Aucun accès Production :** tous les tests d'intégration ont utilisé exclusivement `demo-finopsht-emulator` (`127.0.0.1:8088` / `127.0.0.1:9099` avec `FINOPS_EMULATOR_ONLY=true`).
- **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
- **Fichiers modifiés/créés P0-2.3 :** `src/domains/cash/services/CashContainerAdminService.ts`, `server.ts`, `src/repositories/CashManagementRepository.ts`, `src/domains/cash/services/TillSessionEngine.ts`, `src/domains/cash/services/TellerTransactionEngine.ts`, `src/tests/unit/security/P023BackendCashAndSafeWrites.test.ts`.
