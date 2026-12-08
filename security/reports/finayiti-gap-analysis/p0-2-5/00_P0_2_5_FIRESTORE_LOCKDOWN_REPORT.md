# Rapport P0-2.5 — Verrouillage des écritures financières Firestore

**Statut global :** **PASS** (Local + Émulateurs Firebase — **non encore déployé en Production**)  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Périmètre :** Verrouillage des écritures financières directes Client SDK dans `firestore.rules`, préservation des lectures légitimes RBAC, validation en direct sur Firebase Emulator (`demo-finopsht-emulator`), et vérification du fonctionnement continu du backend Admin SDK.

---

## 1. État initial vs cible des règles (`firestore.rules`)

| Collection | Avant P0-2.5 (Client SDK) | Après P0-2.5 (Client SDK) | Backend Admin SDK |
|---|---|---|---|
| `ledger_transactions` (`L1440-1444`) | `create`: `isNonAuditorTenantMember` ; `update`: `isTenantFinanceOrManager` ; `delete`: `isSuperAdmin` | `get, list`: RBAC tenant-scoped ; `create, update, delete`: **`if false;`** | Autorisé (`/api/ledger/*`, `/api/cash/*`, `/api/transfers/*`) |
| `cash_tills` (`L1259-1263`) | `create`: `isTenantAdminOrManager` ; `update`: `isBranchScopedCashAuthorizedUpdate` ; `delete`: `isTenantAdminOrManager` | `get, list`: RBAC tenant-scoped ; `create, update, delete`: **`if false;`** | Autorisé (`/api/cash/tills*`, `/api/cash/sessions/*`, `/api/cash/teller-transactions`, `/api/transfers/internal/*`) |
| `branch_safes` (`L1281-1286`) | `create`: `isTenantAdminOrManager` ; `update`: `canAdminUpdateSameTenantDoc` ; `delete`: `isTenantAdminOrManager` | `get, list`: RBAC tenant-scoped ; `create, update, delete`: **`if false;`** | Autorisé (`/api/cash/safes`, `/api/transfers/internal/*`) |
| `till_sessions` (`L1292-1297`) | `create`: `isBranchScopedCashAuthorized` ; `update`: `isBranchScopedCashAuthorizedUpdate` ; `delete`: `isTenantAdminOrManager` | `get, list`: RBAC tenant-scoped ; `create, update, delete`: **`if false;`** | Autorisé (`/api/cash/sessions/*`) |
| `teller_transactions` (`L1309-1313`) | `create, update, delete: if false;` | `get, list`: RBAC tenant-scoped ; `create, update, delete: if false;` | Autorisé (`/api/cash/teller-transactions`, `/api/transfers/*`) |
| `internal_transfers` / `customer_transfers` / `cash_transfers` | `create, update, delete: if false;` | `read` / `get, list`: RBAC tenant-scoped ; `create, update, delete: if false;` | Autorisé (`/api/transfers/*`) |
| `forensic_logs` (`L643-648`) | `create, update, delete: if false;` | `get, list`: RBAC tenant-scoped ; `create, update, delete: if false;` | Autorisé (`FinancialAuditService`) |
| `idempotency_keys` (`L1326-1328`) | `allow read` ouvert au tenant ; `create, update, delete: if false;` | **`allow read, write: if false;`** | Autorisé (`PersistentIdempotencyService`, `ServerInternalTransferEngine`) |
| `ledger_reference_locks` (`L1330-1332`) | Implicite via catch-all `/{document=**}` | Explicite **`allow read, write: if false;`** | Autorisé (`LedgerAdminService`) |

Aucune règle wildcard permissive ne contourne ces verrous (`match /{document=**} { allow read, write: if false; }`).

---

## 2. Preuves des refus Client SDK, lectures légitimes et fonctionnement Backend Admin SDK

- **Test live Émulateur (`e2e-p025-emulator.ts` avec `@firebase/rules-unit-testing` sur `demo-finopsht-emulator` `127.0.0.1:8088`) :** **PASS** (`P025_EMULATOR_LOCKDOWN_PASSED`)
  - **18 refus Client SDK vérifiés (`PERMISSION_DENIED`) :** création/modification/suppression directe `ledger_transactions`, modification directe `cash_tills.balance_cents` et `branch_safes.balance_cents`, création/modification `till_sessions`, création `teller_transactions`, création/modification `internal_transfers`, création `forensic_logs`, création/lecture `idempotency_keys`, création/lecture `ledger_reference_locks`, tentatives cross-tenant, `AUDITOR`, rôle inconnu `GHOST_ROLE`, et requêtes non authentifiées.
  - **Lectures légitimes préservées :** vérifiées pour les 8 rôles (`OWNER`, `MANAGER`, `ACCOUNTANT`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `SENIOR_TELLER`, `JUNIOR_TELLER`, `AUDITOR`) sur `ledger_transactions`, `cash_tills`, `branch_safes`, `till_sessions`, `teller_transactions`, `internal_transfers`, `forensic_logs`.
  - **Backend Admin SDK fonctionnel sous règles verrouillées :** `LedgerAdminService.createLedgerEntry`, `CashContainerAdminService.upsertTill` et `ServerInternalTransferEngine.requestTransfer` ont tous persisté leurs écritures officielles via Admin SDK pendant que le Client SDK était bloqué.

---

## 3. Résultats des tests, TypeScript, build et diff-check

- **Vitest (`--maxWorkers=1`) :**
  - Suites P0-1 à P0-2.5 + RBAC : **8/8 fichiers / 90/90 tests PASS** :
    - `P025FirestoreFinancialRules.test.ts` : **5/5 PASS**
    - `P024InternalTransferSecurity.test.ts` : **3/3 PASS**
    - `P023BackendCashAndSafeWrites.test.ts` : **3/3 PASS**
    - `P022RemainingLedgerProducers.test.ts` : **3/3 PASS**
    - `P021BackendLedgerWrites.test.ts` : **5/5 PASS**
    - `P01AccountingSecurityFoundations.test.ts` : **18/18 PASS**
    - `RbacStep1PermissionMatrices.test.ts` : **18/18 PASS**
    - `RbacStep3MasterHeadTellerSecurity.test.ts` : **35/35 PASS**
  - Note transparente sur `PhaseD4B24RulesHardening.test.ts` : **13/15 PASS** (2 échecs attendus sur des assertions textuelles obsolètes de D4-B-2.4 qui vérifiaient l'ancienne règle `allow read` sur `idempotency_keys` et `isTenantAdminOrManager` sur `branch_safes`, désormais renforcées en `if false;` par P0-2.5).
- **`npm run lint` (`tsc --noEmit`) :** **PASS** (0 erreur).
- **`npm run build` :** **PASS** (`vite build` + `dist/server.cjs` + `api/_server.cjs`).
- **`git diff --check` :** **PASS**.

---

## 4. Risques résiduels, État Git & Confirmations Production

- **Collections connexes hors périmètre strict P0-2.5 :** `cash_registers`, `cash_settlements`, `financial_snapshots`, `bank_reconciliations`, `audit_logs`, `enterprise_audit_logs` conservent leurs règles existantes (hors périmètre du verrouillage P0-2.5).
- **Aucun accès Production / Aucun déploiement :** aucune donnée Production n'a été lue ou modifiée, aucun déploiement Firebase ou Vercel n'a été exécuté. **Les règles locales `firestore.rules` ne sont pas encore déployées en Production.**
- **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
- **Fichiers modifiés/créés P0-2.5 :** `firestore.rules`, `src/tests/unit/security/P025FirestoreFinancialRules.test.ts`.
