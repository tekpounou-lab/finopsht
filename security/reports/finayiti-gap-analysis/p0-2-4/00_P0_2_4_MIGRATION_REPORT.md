# Rapport P0-2.4 — Migration Backend des Producteurs de Transferts Internes

**Statut global :** **PASS** (Local + Émulateurs Firebase)  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Périmètre :** Migration vers le backend de tous les producteurs de transferts internes (`STT`, `TTS`, `STS`, alimentation de coffre) et remises clients (`TransferIntakeEngine`, `TransferPayoutEngine`), ainsi que la neutralisation fail-closed de `CashManagementRepository.saveTransfer`.

---

## 1. Résumé exécutif

- **Endpoint ajouté :** `POST /api/transfers/internal/fund-safe` dans `src/routes/transferRoutes.ts` (relié à `ServerInternalTransferEngine.fundSafe`, imposant `PENDING_APPROVAL` et Maker-Checker).
- **Correctif Admin SDK :** `ServerInternalTransferEngine.requestTransfer` a été corrigé pour ne plus transmettre `bank_reference: undefined` / `funding_category: undefined` à Firestore Admin SDK.
- **Producteurs Client SDK migrés / neutralisés :**
  - `CashTransferEngine.ts` (`WP-B15`) : `initiateTransfer`, `fundSafe`, `approveAndExecuteTransfer`, `rejectTransfer`, `requestTransfer` délèguent exclusivement aux endpoints `/api/transfers/internal/*` via `safeFetchJson` (aucune écriture Client SDK sur `internal_transfers`, `cash_tills`, `branch_safes`, `ledger_transactions`).
  - `TransferIntakeEngine.ts` (`WP-L20`) : `recordInboundTransfer` délègue exclusivement à `/api/transfers/intake`.
  - `TransferPayoutEngine.ts` (`WP-L21`) : `executePayout` délègue exclusivement à `/api/transfers/payout`.
  - `TransferPayoutDialog.tsx` : suppression du fallback Client SDK ; exige une session authentifiée pour appeler `/api/transfers/payout`.
  - `CashManagementRepository.saveTransfer` : bloqué fail-closed (`[INTERNAL_TRANSFER_CLIENT_WRITE_DISABLED]`).

---

## 2. Matrice des Write Points T2 de transferts

| Write Point | Fichier / Fonction | Opération | État final | Preuve |
|---|---|---|---|---|
| `WP-B01..B04`, `WP-L01` | `ServerInternalTransferEngine.approveTransfer` | `cash_tills`, `branch_safes`, `ledger_transactions` (`gl_xfer_*`) | **ALREADY_BACKEND** | `e2e-p024-emulator.ts` |
| `WP-B05`, `WP-L02` | `ServerTransferIntakeEngine.recordInboundTransfer` | `cash_tills`, `customer_transfers`, `ledger_transactions` | **ALREADY_BACKEND** | `e2e-p024-emulator.ts` |
| `WP-B06`, `WP-L03` | `ServerTransferPayoutEngine.executePayout` | `cash_tills`, `customer_transfers`, `ledger_transactions` | **ALREADY_BACKEND** | `e2e-p024-emulator.ts` |
| `WP-B15` | `CashTransferEngine` (`initiateTransfer`, `fundSafe`, `approveAndExecuteTransfer`, `rejectTransfer`, `requestTransfer`) | `internal_transfers`, `cash_tills`, `branch_safes`, `ledger_transactions` | **MIGRATED** | `P024InternalTransferSecurity.test.ts` |
| `WP-L20` | `TransferIntakeEngine.recordInboundTransfer` | `customer_transfers`, `cash_tills`, `ledger_transactions` | **MIGRATED** | `P024InternalTransferSecurity.test.ts` |
| `WP-L21` | `TransferPayoutEngine.executePayout` & `TransferPayoutDialog.tsx` | `customer_transfers`, `cash_tills`, `ledger_transactions` | **MIGRATED** | `P024InternalTransferSecurity.test.ts` |
| `saveTransfer` | `CashManagementRepository.saveTransfer` | `internal_transfers` | **BLOCKED** | `[INTERNAL_TRANSFER_CLIENT_WRITE_DISABLED]` |

---

## 3. Matrice RBAC, Maker-Checker & Interdiction `HEAD_TELLER` / `MASTER_HEAD_TELLER`

- **`OWNER`, `MANAGER`, `ADMIN` :** autorisés selon le périmètre et le Maker-Checker (`approverId !== initiator_id`).
- **`HEAD_TELLER` & `MASTER_HEAD_TELLER` :** **strictement bloqués** sur `approveTransfer` et `rejectTransfer` côté serveur (`transferRoutes.ts`, `ServerInternalTransferEngine.ts`, `BackendAuthorizationService.ts`, `canApproveInternalTransferRole`).
- **`AUDITOR` :** strictement en lecture seule (`FORBIDDEN_ROLE`).
- **Rôle inconnu :** refus par défaut (`FORBIDDEN_ROLE`).

---

## 4. Résultats des tests & vérifications

| Vérification | Portée | Résultat |
|---|---|---|
| **Émulateur Firestore (`e2e-p024-emulator.ts` sur `demo-finopsht-emulator`)** | Création STT/TTS/STS (`PENDING_APPROVAL`), rejet devise incompatible, rejet self-approval Maker-Checker, rejet `HEAD_TELLER` et `MASTER_HEAD_TELLER` sur approbation et rejet, approbation concurrente (`Promise.allSettled` -> 1 `COMPLETED` + 1 rejet), projections `branch_safes` (100000 -> 75000) et `cash_tills` (10000 -> 35000), écriture GL équilibrée (`gl_xfer_*`), intake + double payout concurrent (solde caisse déduit 1 seule fois), rejet cross-tenant | **PASS** (`P024_EMULATOR_INTEGRATION_PASSED`) |
| **Vitest (`--maxWorkers=1`)** | `P024InternalTransferSecurity.test.ts` (3/3), `P023BackendCashAndSafeWrites.test.ts` (3/3), `P022RemainingLedgerProducers.test.ts` (3/3), `P021BackendLedgerWrites.test.ts` (5/5), `P01AccountingSecurityFoundations.test.ts` (18/18), `RbacStep1PermissionMatrices.test.ts` (18/18), `RbacStep3MasterHeadTellerSecurity.test.ts` (35/35) | **PASS** (7 fichiers / **85/85 tests**) |
| **`npm run lint` (`tsc --noEmit`)** | Vérification TypeScript complète | **PASS** (0 erreur) |
| **`npm run build`** | `vite build` + `dist/server.cjs` + `api/_server.cjs` | **PASS** |
| **`git diff --check`** | Hygiène des diffs | **PASS** |

---

## 5. Risques résiduels, État Git & Confirmation Production

- **`firestore.rules` :** non modifié dans cette phase (risque transitoire jusqu'à la phase de verrouillage dédiée).
- **Concurrence distribuée multi-instance Vercel :** `NOT_VERIFIED` localement (tests effectués exclusivement sur `demo-finopsht-emulator` `127.0.0.1:8088` / `127.0.0.1:9099` avec `FINOPS_EMULATOR_ONLY=true`, zéro accès Production).
- **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
- **Fichiers modifiés/créés P0-2.4 :** `src/routes/transferRoutes.ts`, `src/domains/cash/services/ServerInternalTransferEngine.ts`, `src/domains/cash/services/CashTransferEngine.ts`, `src/domains/cash/services/TransferIntakeEngine.ts`, `src/domains/cash/services/TransferPayoutEngine.ts`, `src/components/cash/TransferPayoutDialog.tsx`, `src/repositories/CashManagementRepository.ts`, `src/tests/unit/security/P024InternalTransferSecurity.test.ts`.
