# P0-2.9 — Suppression des Dernières Écritures Client SDK sur `ledger_transactions`

**Date :** 2026-12-08  
**Branche :** `main`  
**HEAD de référence :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Statut :** **PASS**  
**`firestore.rules` :** Non modifié (SHA-256 inchangé : `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A`)

---

## 1. État initial

La revue Release P0-2 avait relevé le verdict `NO_GO` en raison de deux voies d'écriture Client SDK encore actives sur `ledger_transactions` :
1. `src/components/ledger/DataIntegrityDialog.tsx:220` (`setDoc(getDbDoc("ledger_transactions", txToSave.id), txToSave, { merge: true })`), monté dans `src/pages/FinanceLedger.tsx:822`.
2. `src/domains/organization/services/DepartmentIntegrityService.ts:254,318` (`updateDoc(doc(db, "ledger_transactions", tx.id), ...)`), appelé depuis `src/pages/SystemHealthConsole.tsx:107`.

---

## 2. Analyse des deux parcours

1. **`DataIntegrityDialog.tsx` :**
   - Audite les anomalies d'attribution structurelle (`branchId`, `departmentId`, `employeeId`, `costCenter` / `costCenterId`) et effectuait un `setDoc(..., { merge: true })` direct depuis le navigateur, sans distinction entre écritures brouillons et écritures officielles `POSTED`/`LOCKED`.
   - Aucun endpoint existant (`/api/ledger/entries`, `/reverse`, `/batch-delete`) ne permettait de réparer uniquement les champs d'attribution sur des brouillons non postés.
2. **`DepartmentIntegrityService.ts` :**
   - `autoHealIntegrity` (`L254`) normalisait `departmentId` / `department_id` sur `ledger_transactions` via `updateDoc` Client SDK.
   - `updateDepartmentAndCascade` (`L318`) exécutait `updateDoc` sur `ledger_transactions` même lorsque `tx.departmentId === departmentId` déjà.

---

## 3. Modifications effectuées & Endpoints créés

- **Backend (`src/domains/accounting/services/LedgerAdminService.ts` + `server.ts`) :**
  - Création de `LedgerAdminService.repairAttribution` et de la route authentifiée `POST /api/ledger/entries/:txId/repair-attribution` (`mapLedgerErrorToStatus` inclut `LEDGER_ENTRY_IMMUTABLE` → `409`).
  - Contrôles appliqués : `BackendAuthorizationService` (`operation: "LEDGER_WRITE"`, contrôle tenant + succursale pour `MANAGER`, refus `AUDITOR` / caissiers / rôles inconnus), liste blanche stricte des champs (`branchId`, `departmentId`, `department_id`, `employeeId`, `costCenter`), rejet strict de toute écriture `POSTED`, `LOCKED`, `SEALED`, `VALIDATED`, `PAID`, `REVERSED`, `PESSIMISTIC_LOCKED`, `isImmutable === true`, `isLocked === true`, ou `posted === true`, idempotence (`idempotency_keys`), transaction Firestore atomique et audit HMAC V2 (`forensic_logs`).
- **Repository (`src/repositories/LedgerRepository.ts`) :**
  - Ajout de `LedgerRepository.repairAttribution(...)` appelant `POST /api/ledger/entries/:txId/repair-attribution` (sans fallback Client SDK).
- **UI & Services migrés :**
  - `src/components/ledger/DataIntegrityDialog.tsx` : suppression des imports `getDbDoc`/`setDoc`, routage via `LedgerRepository.repairAttribution`, gestion claire des écritures officielles ignorées (`POSTED`/`LOCKED`) et des erreurs backend sans fallback Client SDK.
  - `src/domains/organization/services/DepartmentIntegrityService.ts` : suppression des deux `updateDoc(doc(db, "ledger_transactions", ...))` (`L254` et `L318`), routage via `LedgerRepository.repairAttribution` avec tolérance explicite pour les écritures officielles immuables.

---

## 4. Inventaire final des références `ledger_transactions` dans `src/`

- **Voies P0-2.9 (`DataIntegrityDialog.tsx`, `DepartmentIntegrityService.ts`) :** **0** écriture Client SDK.
- **Écritures actives officielles :** `LedgerAdminService.ts`, `FinancialTransactionContext.ts`, `CashContainerAdminService.ts`, `ServerInternalTransferEngine.ts`, `ServerTransferIntakeEngine.ts`, `ServerTransferPayoutEngine.ts`, `TillSessionAdminService.ts`, `ApprovalExecutionWorker.ts` — toutes côté **Server Admin SDK** uniquement.
- **Lectures / Labels UI :** `BulkTransactionImportDialog.tsx:748` (label/métadonnée, import via `/api/ledger/bulk-import`), `MasterDataSynchronizationService.ts:214..407` (`getDocs` lecture), `DataCleanupAndSSOTService.ts:5` (commentaire), `AnalyticsRepository.ts`, `SynchronizationEngine.ts`, `useLedgerTransactions.ts`, `useRealtimeEnterpriseSync.ts`.
- **Autres fichiers legacy/scripts hors périmètre P0-2.9 :** `LedgerOrphanRemediationService.ts:270` (outil admin legacy), `LedgerSeedService.ts:176` (seed dev), `PayrollService.ts:916,1279` (module paie legacy — hors P0-2.9), `src/scripts/cleanupObsoleteFields.ts`, `src/scripts/migrateDateFields.ts` (scripts CLI). *(Déjà bloqués par `firestore.rules` côté Client SDK).*

---

## 5. Résultats des tests & État Git

| Vérification | Périmètre | Résultat |
|---|---|---|
| Émulateur live (`src/tests/e2e-p029-emulator.ts`) | `127.0.0.1:8088` (`demo-finopsht-emulator`) : blocage `updateDoc` Client SDK, réparation `DRAFT` persistée, refus `POSTED` (`LEDGER_ENTRY_IMMUTABLE`) | **PASS — 3/3 checks** |
| 10 suites Vitest sécurité (`--maxWorkers=1`) | `P029`, `P028`, `P027`, `P026`, `P025`, `P022`, `P021`, `P01`, `RbacStep1`, `RbacStep3` | **PASS — 10/10 fichiers, 106/106 tests** |
| Vérification TypeScript | `npm run lint` (`tsc --noEmit`) | **PASS — Exit code 0** |
| Build de production | `npm run build` (`vite build` + `esbuild server.ts`) | **PASS — Exit code 0** |
| Hygiène Git | `git diff --check` | **PASS — Exit code 0** |

- **Fichiers modifiés en P0-2.9 :** `src/domains/accounting/services/LedgerAdminService.ts`, `server.ts`, `src/repositories/LedgerRepository.ts`, `src/components/ledger/DataIntegrityDialog.tsx`, `src/domains/organization/services/DepartmentIntegrityService.ts`.
- **Fichiers créés en P0-2.9 :** `src/tests/unit/security/P029RemainingLedgerClientWrites.test.ts`, `src/tests/e2e-p029-emulator.ts`, `security/reports/finayiti-gap-analysis/p0-2-9/00_P0_2_9_REMAINING_LEDGER_CLIENT_WRITES_REPORT.md`.
- **État Git :** `25` fichiers modifiés (`M`) + `16` entrées non suivies (`??`) sur `main` (`HEAD` `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`), aucun commit/push.

---

## 6. Risques résiduels & Verdict

- **Risques résiduels :** `PayrollService.ts` (`L916,1279`) et `LedgerOrphanRemediationService.ts` (`L270`) contiennent encore des références Client SDK legacy (hors parcours P0-2.9) qui seront rejetées par `firestore.rules` si invoquées côté client.
- **Verdict P0-2.9 :** **PASS** — Les deux voies Client SDK identifiées (`DataIntegrityDialog.tsx` et `DepartmentIntegrityService.ts`) sont entièrement éliminées sans assouplir `firestore.rules`.
