# Rapport P0-2.2 — Migration des producteurs restants du Grand Livre

**Statut global :** **PASS** (Local + Firebase Emulator)  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Périmètre :** Migration des producteurs `ledger_transactions` Client SDK restants issus de l'inventaire T2 (`01_COMPLETE_WRITE_PATH_INVENTORY.md`), hors moteurs caisse/coffre/transferts (`WP-L19`, `WP-L20`, `WP-L21`).

---

## 1. Inventaire T2 des producteurs `ledger_transactions` & état de migration

| ID T2 | Fichier / Fonction | Statut P0-2.1 / P0-2.2 | Mécanisme actuel |
|---|---|---|---|
| `WP-L01..L07` | Moteurs serveur Admin SDK & `sealCycleWithAdmin` | Déjà serveur | Admin SDK |
| `WP-L10`, `WP-L13`, `WP-L14`, `WP-L18` | `LedgerRepository.save`, `batchSave`, `bulkImportWithAudit`, `DashboardShell.onAddTransaction` | **Migré en P0-2.1** | `POST /api/ledger/entries` & `/api/ledger/bulk-import` |
| `WP-L11`, `WP-L12` | `LedgerRepository.reverseTransaction` & `FinanceLedger.tsx` (`handleReverseTransaction`, `handleBatchReverseTransactions`) | **Migré en P0-2.2** | `POST /api/ledger/entries/:txId/reverse` (`FinancialTransactionContext.executeReversal`) |
| `WP-L15` | `LedgerRepository.batchDeleteTransactions` | **Migré & durci en P0-2.2** | `POST /api/ledger/entries/batch-delete` (`LedgerAdminService.deleteDraftTransactions`) — **refus strict** de toute écriture `POSTED` / `LOCKED` / `REVERSED` / `isImmutable` / `isLocked` (`OFFICIAL_LEDGER_DELETE_FORBIDDEN`), suppression limitée aux brouillons (`DRAFT`/`TEMP`/`PENDING_IMPORT`) avec audit HMAC V2 |
| `WP-L16` | `LedgerRepository.cleanOrphanTransactions` | **Désactivé fail-closed en P0-2.2** | Lève `[ORPHAN_CLEANUP_DISABLED]` sans aucune lecture/suppression/mutation Client SDK |
| `WP-L17` | `EmployeeReceivableRepository.approveProposal` | **Migré en P0-2.2** | Délègue désormais à `LedgerRepository.batchSave` (`POST /api/ledger/bulk-import`) |
| `WP-L08`, `WP-L09` | `PayrollRepository.sealCycleWithBatch`, `rollbackCycleWithBatch` | **Migré en P0-2.2** | Délèguent les écritures `ledger_transactions` à `LedgerRepository.batchSave` (`POST /api/ledger/bulk-import`) |
| `WP-L19..L21` | `TillSessionEngine.ts`, `TransferIntakeEngine.ts`, `TransferPayoutEngine.ts` (legacy client caisse/coffre) | **Hors périmètre P0-2.2** | Conservés pour la phase dédiée caisse/coffre/transferts (risque transitoire dans `firestore.rules`) |

---

## 2. Endpoints réutilisés ou ajoutés

- **Réutilisé :** `POST /api/ledger/entries/:txId/reverse` (`LedgerAdminService.reverseLedgerEntry` -> `FinancialTransactionContext.executeReversal`).
- **Réutilisé :** `POST /api/ledger/bulk-import` (`LedgerAdminService.bulkImportLedgerEntries`).
- **Ajouté :** `POST /api/ledger/entries/batch-delete` (`LedgerAdminService.deleteDraftTransactions`) :
  - `authenticateToken` + `BackendAuthorizationService.authorize` (`LEDGER_WRITE`).
  - Lecture préalable de tous les documents dans `runTransaction`.
  - Contrôle tenant (`FORBIDDEN_TENANT_ACCESS`) et portée succursale (`FORBIDDEN_BRANCH_ACCESS`).
  - Refus systématique (`OFFICIAL_LEDGER_DELETE_FORBIDDEN`, HTTP 403) si `isImmutable === true`, `isLocked === true`, ou `status` hors `{DRAFT, TEMP, PENDING_IMPORT}`.
  - Audit `forensic_logs` HMAC V2 + clôture `idempotency_keys` dans la même transaction.

---

## 3. Résultats des tests & vérifications

| Vérification | Portée | Résultat |
|---|---|---|
| **Émulateur Firestore (`e2e-p022-emulator.ts` sur `demo-finopsht-emulator`)** | Contrepassations concurrentes (`Promise.allSettled` -> 1 succès `REVERSED` + 1 rejet `INVALID_REVERSAL_STATUS`), refus suppression `REVERSED`/`POSTED` (`OFFICIAL_LEDGER_DELETE_FORBIDDEN`), refus cross-tenant (`FORBIDDEN_TENANT_ACCESS`), suppression contrôlée d'un `DRAFT` vérifiée en base | **PASS** (`P022_EMULATOR_INTEGRATION_PASSED`) |
| **Vitest (`--maxWorkers=1`)** | `P022RemainingLedgerProducers.test.ts` (3/3), `P021BackendLedgerWrites.test.ts` (5/5), `P01AccountingSecurityFoundations.test.ts` (18/18), `RbacStep3MasterHeadTellerSecurity.test.ts` (35/35), `RbacStep1PermissionMatrices.test.ts` (18/18) | **PASS** (5 fichiers / **79/79 tests**) |
| **`npm run lint` (`tsc --noEmit`)** | Vérification TypeScript complète | **PASS** (0 erreur) |
| **`npm run build`** | `vite build` + `dist/server.cjs` + `api/_server.cjs` | **PASS** |
| **`git diff --check`** | Hygiène des diffs | **PASS** |

**Limitations :**
- Les producteurs legacy caisse/coffre/transferts (`WP-L19..L21`) restent hors périmètre P0-2.2 et `firestore.rules` n'a pas encore été verrouillé (risque transitoire).
- La concurrence distribuée multi-instance Vercel reste `NOT_VERIFIED` localement.

---

## 4. Fichiers modifiés / créés & État Git (STOP GATE)

- **Modifiés (P0-2.2) :** `src/domains/accounting/services/LedgerAdminService.ts`, `server.ts`, `src/repositories/LedgerRepository.ts`, `src/pages/FinanceLedger.tsx`, `src/repositories/EmployeeReceivableRepository.ts`, `src/repositories/PayrollRepository.ts`
- **Créé (Tests P0-2.2) :** `src/tests/unit/security/P022RemainingLedgerProducers.test.ts`
- **Préservés :** `package.json`, `package-lock.json`, `src/components/DashboardShell.tsx`, `src/domains/accounting/security/*`, `src/tests/unit/security/P01*`, `P021*`, `security/`
- **`firestore.rules` :** non modifié. Aucun commit, push, déploiement ni accès Production.
