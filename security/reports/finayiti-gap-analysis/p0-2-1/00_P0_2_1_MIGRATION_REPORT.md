# Rapport P0-2.1 — Backend-Owned Ledger Writes (Première Migration)

**Statut global :** **PASS** (Local + Firebase Emulator)  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Périmètre :** Première migration des écritures du Grand Livre vers le backend Express/Admin SDK (`POST /api/ledger/entries`, `POST /api/ledger/bulk-import`, `POST /api/ledger/entries/:txId/reverse`) et migration des producteurs `LedgerRepository` (`save`, `batchSave`, `bulkImportWithAudit`) et `DashboardShell` (`onAddTransaction`).

---

## 1. Résumé des modifications & fichiers touchés

- **Créé :** `src/domains/accounting/services/LedgerAdminService.ts`
  - Implémente `createLedgerEntry`, `bulkImportLedgerEntries`, et `reverseLedgerEntry` sur les fondations P0-1/P0-1.2 (`BackendAuthorizationService`, `AccountingValidator`, `PersistentIdempotencyService`, `FinancialTransactionContext`, `FinancialAuditService`).
- **Modifié :** `server.ts`
  - Enregistrement des routes authentifiées (`authenticateToken`) :
    - `POST /api/ledger/entries`
    - `POST /api/ledger/bulk-import`
    - `POST /api/ledger/entries/:txId/reverse`
- **Modifié (Producteurs migrés) :**
  - `src/repositories/LedgerRepository.ts` : `save`, `batchSave`, et `bulkImportWithAudit` passent désormais par `safeFetchJson("/api/ledger/entries")` et `safeFetchJson("/api/ledger/bulk-import")` en ne transmettant que l'intention métier (omission explicite de `status`, `createdAt`, `updatedAt`, `isImmutable`, `isLocked`, `signerId`, `postedAt`, `actor_uid`, `tenant_id`).
  - `src/components/DashboardShell.tsx` : `onAddTransaction` (`PayrollEngine`) n'écrit plus directement dans `ledger_transactions` via Client SDK (`setDoc`), il délègue à `LedgerRepository.save(...)`.
- **Créé (Tests) :** `src/tests/unit/security/P021BackendLedgerWrites.test.ts`

---

## 2. Producteurs migrés vs non migrés

### Producteurs migrés (P0-2.1)
1. `LedgerRepository.save` -> `POST /api/ledger/entries`
2. `LedgerRepository.batchSave` -> `POST /api/ledger/bulk-import`
3. `LedgerRepository.bulkImportWithAudit` -> `POST /api/ledger/bulk-import` (lots <= 200 entrées atomiques)
4. `DashboardShell.tsx` (`PayrollEngine.onAddTransaction`) -> `LedgerRepository.save` -> `POST /api/ledger/entries`
5. `FinanceLedger.tsx` (`handleSaveTransaction`, `handleCsvImport`) -> consomment déjà `LedgerRepository.save` et `LedgerRepository.bulkImportWithAudit` (automatiquement migrés sans double chemin d'écriture).

### Producteurs non migrés (hors périmètre P0-2.1)
- `LedgerRepository.reverseTransaction`, `LedgerRepository.batchDeleteTransactions`, `LedgerRepository.cleanOrphanTransactions`.
- Producteurs caisse/coffre/transferts (`CashManagementRepository`, `TillSessionEngine`, `TransferPayoutDialog`, `InternalTransferDialog`, `FundSafeModal`, etc.) prévus pour les phases suivantes.
- **Risque transitoire `firestore.rules` :** `firestore.rules` n'a **pas** été modifié pendant P0-2.1 afin de ne pas casser les producteurs non migrés. Les anciennes règles autorisant encore certaines écritures Client SDK restent un risque transitoire jusqu'à la phase dédiée de verrouillage post-migration.

---

## 3. Contrôles de sécurité, unicité métier & atomicité

- **Authentification & Autorisation :** `authenticateToken` (Firebase ID token) + `BackendAuthorizationService.authorize` exécutés **avant** `AccountingValidator` (aucune confiance accordée à `actor_uid`, `role`, `tenant_id` ou `status` client). `AUDITOR` lecture seule, rôles inconnus rejetés, `targetBranchId` exigé pour les rôles branch-scoped, restrictions `MASTER_HEAD_TELLER` / `HEAD_TELLER` préservées.
- **Idempotence :** `PersistentIdempotencyService` avec liaison d'acteur (`IDEMPOTENCY_ACTOR_MISMATCH`), empreinte canonique SHA-256, replay contrôlé et isolation par tenant.
- **Unicité métier (`(businessId, operationType, businessReference)`) :** garantie atomiquement dans `runTransaction` via la collection dédiée `ledger_reference_locks/{ref_${safeBiz}_${safeOp}_${sha256(ref)}}` (distincte de `idempotency_keys`). Deux requêtes concurrentes ou deux clés HTTP distinctes portant la même `businessReference` produisent exactement **1 écriture** et un rejet `DUPLICATE_BUSINESS_REFERENCE` (HTTP 409).
- **Atomicité :** dans une seule transaction Firestore (lectures avant écritures), création de `ledger_transactions/{id}` (`status: "POSTED"` côté serveur) + `ledger_reference_locks/{lockId}` + `forensic_logs/{flogId}` (HMAC V2) + `idempotency_keys/{idemId}` (`COMPLETED`). Aucun effet externe non idempotent dans le callback.
- **Bulk Import :**
  - `<= 200` entrées (`MAX_ATOMIC_BULK_ENTRIES`) : **1 transaction Firestore atomique globale** (`SINGLE_ATOMIC_TRANSACTION`, `globalAtomic: true`), détection des doublons intra-lot (`DUPLICATE_BUSINESS_REFERENCE_IN_BATCH`) et des collisions persistées (`DUPLICATE_BUSINESS_REFERENCE`).
  - `201..1000` entrées : traitement séquentiel par tranches de 200 (`CHUNKED_PARTIAL_ATOMICITY`, `globalAtomic: false`, jamais `Promise.all`) avec statut par tranche et clé d'idempotence déterministe `${key}_chunk_${i}`.
- **Soldes & projections :** aucun solde `cash_tills` / `branch_safes` n'est accepté du client ni modifié hors périmètre dans cette phase.

---

## 4. Résultats des tests & vérifications

| Vérification | Portée | Résultat |
|---|---|---|
| **Émulateur Firestore (`e2e-p021-emulator.ts`)** | Concurrence locale sur `businessReference`, 2 clés HTTP différentes, isolation multi-tenant, rollback total sur échec d'audit, bulk import atomique, persistance `ledger_transactions`, `ledger_reference_locks`, `forensic_logs` (HMAC V2 64 hex) | **PASS** (`P021_EMULATOR_INTEGRATION_PASSED`) |
| **Vitest (`--maxWorkers=1`)** | `P021BackendLedgerWrites.test.ts` (5/5), `P01AccountingSecurityFoundations.test.ts` (18/18), `RbacStep3MasterHeadTellerSecurity.test.ts` (35/35), `RbacStep1PermissionMatrices.test.ts` (18/18) | **PASS** (4 fichiers / **76/76 tests**) |
| **`npm run lint` (`tsc --noEmit`)** | Vérification TypeScript complète | **PASS** (0 erreur) |
| **`npm run build`** | `vite build` + `dist/server.cjs` + `api/_server.cjs` | **PASS** |
| **`git diff --check`** | Hygiène des diffs | **PASS** |

**Limitation explicite :** La concurrence distribuée multi-instances Vercel en production reste `NOT_VERIFIED` localement (les tests `Promise.allSettled` sur émulateur valident la sérialisation transactionnelle locale uniquement).

---

## 5. État Git & STOP GATE

- **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
- **`firestore.rules` :** non modifié.
- Aucun commit, aucun push, aucun déploiement, aucune opération sur Production.
- En attente de votre revue et autorisation explicite avant commit/déploiement ou démarrage de **P0-2.2**.
