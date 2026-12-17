# FINOPS ERP — GATE 17D.2F-R : REMÉDIATION CIBLÉE DES 3 CAUSES P1 & PROTECTION TELLER

**Date :** 2026-12-16  
**Mode :** LOCAL-ONLY — TARGETED REMEDIATION (aucune modification de `firestore.rules`, `firestore.indexes.json` ou `firebase.json`)  
**Dépôt :** `C:/Users/yjanvier/Documents/finopsht/finopsht` (`main`)

---

## 1. Verdict final

**VERDICT : `PASS`**  
*(Les 3 causes P1 démontrées au Gate 17D.2F sont intégralement corrigées ; zéro régression des opérations de caisse des 4 rôles Teller ; zéro élargissement RBAC ; `firestore.rules`, `firestore.indexes.json` et `firebase.json` 100 % intacts ; `105/106` tests exécutés PASS avec 1 échec préexistant prouvé dans `P12MockDataRemediation.test.ts:193` ; `npx tsc --noEmit`, `npm run build` et `git diff --check` tous `exit 0`.)*

---

## 2. Baseline Git

| Contrôle | Valeur vérifiée |
|---|---|
| Branche | `main` |
| `HEAD` local | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` |
| `origin/main` | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` |
| Index staged | Vide (aucun `git add`, commit ou push) |
| Fichiers protégés (`firestore.rules`, `firestore.indexes.json`, `firebase.json`) | **INTACTS** (`git status --short` vide) |

---

## 3. Liste exacte des fichiers modifiés et créés (13 fichiers)

### Modifiés (11 fichiers, `+211 / -79` lignes)
1. `src/services/PermissionService.ts` — miroirs canoniques 1:1 avec `firestore.rules` (`TENANT_PAYROLL_HR_READER_ROLES`, `TENANT_ADMIN_OR_MANAGER_ROLES`, `TENANT_EMPLOYEE_DIRECTORY_READER_ROLES`) + correction de `OWNER_ADMIN`/`HR_PAYROLL` dans `VALID_NON_SUPER_ROLES`, `accounting.view` et `hasRoleModuleAccess`.
2. `src/contexts/BusinessContext.tsx` — suppression de la denylist fail-open `adminBusinessId` et remplacement par `resolveBusinessContextScopes()` avec 4 allowlists fail-closed distinctes (`hrPayrollBusinessId`, `adminManagerBusinessId`, `analyticsReaderBusinessId`, `ledgerBusinessId`).
3. `src/hooks/useRealtimeEnterpriseSync.ts` — alignement de `GLOBAL_LEDGER_LISTENER_ROLES` sur l'intersection exacte des 3 couches (`SUPER_ADMIN`, `OWNER`, `OWNER_ADMIN`, `ADMIN`, `MANAGER`, `ACCOUNTANT`, `AUDITOR`) ; exclusion des caissiers, `HR_PAYROLL`, `HR_MANAGER`, `DIRECTOR` et `EMPLOYEE`.
4. `src/services/security/SubscriptionAccessControl.ts` — ajout de `OWNER_ADMIN` et `AUDITOR` à `ledger_transactions.allowedRoles` (sans jamais ajouter les caissiers).
5. `src/repositories/LedgerRepository.ts` — `classifyLedgerReadError()` reconnaît `"access denied"` comme `PERMISSION_DENIED` tout en préservant `NETWORK` et `failed-precondition`.
6. `src/repositories/EmployeeRepository.ts` — ajout de `EmployeeRepository.canListAll()` (allowlist canonique fail-closed) ; `listAll()` rejette avant tout appel `getDocs` si `businessId` manque (`MISSING_BUSINESS_ID`) ou si le rôle n'est pas autorisé (`PERMISSION_DENIED`).
7. `src/components/cash/CashConsole.tsx` — conditionne `EmployeeRepository.listAll(businessId, currentUser?.role)` à `EmployeeRepository.canListAll(currentUser?.role)` ; les caissiers conservent 100 % de leurs fonctions de caisse, branches, départements et propre fiche employé sans erreur Firestore.
8. `src/repositories/CashManagementRepository.ts` — conditionne `EmployeeRepository.listAll(cleanBusinessId)` à `EmployeeRepository.canListAll()`.
9. `src/components/ledger/BulkTransactionImportDialog.tsx` — protège les 3 appels à `EmployeeRepository.listAll` par `EmployeeRepository.canListAll()` avec toast d'accès refusé explicite.
10. `src/components/org/components/OrganizationBulkImportModal.tsx` — protège `EmployeeRepository.listAll` par `EmployeeRepository.canListAll()`.
11. `src/tests/unit/security/Gate15AFinancialDataReliability.test.ts` — alignement du test `canMountGlobalLedgerListener` sur le contrat corrigé (caissiers explicitement exclus du listener global Grand Livre).

### Créés (2 nouveaux fichiers de tests)
1. `src/tests/unit/security/Gate17D2FRRemediation.test.ts` — 10 tests couvrant les 19 rôles dans `BusinessContext`, le Grand Livre + `classifyLedgerReadError`, `EmployeeRepository.listAll` (avec preuve `mockGetDocs` non appelé), tous les appelants, et la protection individuelle des 4 rôles Teller (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`).
2. `src/tests/unit/security/Gate17D2FRFirestoreEmulator.test.ts` — 4 tests Firestore Emulator sur `firestore.rules` intactes.

---

## 4. Détail des trois corrections & Protection Teller

- **Phase A (`BusinessContext.tsx`) :** chaque flux tenant-wide est borné par l'allowlist canonique exacte correspondant aux règles Firestore :
  - `hrPayrollBusinessId` → `payroll_cycles`, `salary_advances`, `payroll_bonuses`, `payroll_deductions`, `overtime_requests`, `absence_events`, `payroll_inputs_snapshots`, `salary_structures`, `payroll_profiles`, `compensation_models`, `payroll_policies`.
  - `adminManagerBusinessId` → `invitations` (strictement `SUPER_ADMIN`, `OWNER`, `OWNER_ADMIN`, `ADMIN`, `MANAGER` ; `ACCOUNTANT`/`AUDITOR`/`HR_PAYROLL` exclus).
  - `analyticsReaderBusinessId` → `invoices`, `events`, `forensic_logs`, `role_profiles`, `branch_department_links`.
  - `ledgerBusinessId` → `useLedgerTransactionsState`.
  - Les listeners self-scoped / opérationnels (`employees`, `attendance_records`, `leaves`, `employeeContracts`, `shifts`, `payslips`, `employeeBadges`, `attendanceRules`, `branches`, `departments`, `payrollRecords` via `payroll.view_own`) restent **100 % préservés**.
- **Phase B (Grand Livre) :** `canMountGlobalLedgerListener` correspond exactement aux 7 rôles passant simultanément `PermissionService.can("accounting.view")`, `SubscriptionAccessControl` et `firestore.rules:1556–1578`. `classifyLedgerReadError` classe `"access denied"` en `PERMISSION_DENIED`.
- **Phase C (`EmployeeRepository.listAll`) :** blocage fail-closed avant `getDocs` dans le repository et dans les 4 appelants UI/repo.
- **Addendum Teller :** les 4 rôles (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`) conservent individuellement leurs opérations de caisse (`cash.operate`, `cash.transfer` selon niveau, `cash.supervise` selon niveau), leur présence (`attendance.record_self`) et leur fiche propre (`employees`), tout en restant strictement privés d'accès RH global, d'invitations, d'annuaire complet, de Grand Livre global et d'approbation de transferts internes (`MASTER_HEAD_TELLER` inclus : `transfer.approve === false`, `transfer.reject === false`).

---

## 5. Matrice RBAC Avant / Après (Listeners montés dans `BusinessContext` & `EmployeeRepository.listAll`)

| Rôle | `salary_advances` / `bonuses` / `deductions` (Avant → Après) | `invitations` (Avant → Après) | `invoices` (Avant → Après) | `ledger_transactions` global (Avant → Après) | `EmployeeRepository.listAll` (Avant → Après) |
|---|---|---|---|---|---|
| `OWNER` / `OWNER_ADMIN` / `ADMIN` / `MANAGER` / `SUPER_ADMIN` | Oui → **Oui** | Oui → **Oui** | Oui → **Oui** | Oui → **Oui** | Oui → **Oui** |
| `ACCOUNTANT` / `AUDITOR` | Oui → **Oui** | Oui (erreur) → **Non** | Oui → **Oui** | Oui → **Oui** | Oui → **Oui** |
| `HR_PAYROLL` | Oui → **Oui** | Oui (erreur) → **Non** | Oui → **Oui** | Oui (erreur) → **Non** | Oui → **Oui** |
| `DIRECTOR` / `HR_MANAGER` | Oui (erreur) → **Non** | Oui (erreur) → **Non** | Oui → **Oui** | Non → **Non** | Oui (erreur) → **Non** |
| `JUNIOR_TELLER` / `SENIOR_TELLER` / `HEAD_TELLER` / `MASTER_HEAD_TELLER` | Oui (erreur) → **Non** | Oui (erreur) → **Non** | Oui → **Non** | Oui (erreur GL) → **Non** | Oui (erreur) → **Non** |
| `EMPLOYEE` / `null` / `undefined` / `""` / inconnu | `""`/inconnu: Oui → **Non** | `""`/inconnu: Oui → **Non** | `""`/inconnu: Oui → **Non** | Non → **Non** | Oui (erreur) → **Non** |

---

## 6. Preuves que Firestore Rules sont intactes

- `git status --short -- firestore.rules firestore.indexes.json firebase.json` : **vide** (0 octet modifié).

---

## 7. Tests exécutés et résultats (Phase E — Séquentiel)

| Étape | Commande | Tests | PASS | FAIL | Exit |
|---|---|---|---|---|---|
| **E1** | `npx vitest run src/tests/unit/security/Gate17D2FRRemediation.test.ts` | `10` | `10` | `0` | `0` |
| **E2** | `npx vitest run src/tests/unit/security/RbacStep1PermissionMatrices.test.ts src/tests/unit/security/Gate17D0RCompatibilityRemediation.test.ts src/tests/unit/security/Gate15DEmployeeWorkspaceAndQrExport.test.ts` | `34` | `34` | `0` | `0` |
| **E3** | `npx vitest run src/tests/unit/security/Gate17D2CR2EmployeeOwnPayroll.test.ts` | `11` | `11` | `0` | `0` |
| **E5** | `npx vitest run src/tests/unit/security/Gate15AFinancialDataReliability.test.ts src/tests/unit/security/Gate17BDashboardAndPerformanceRemediation.test.ts` | `20` | `20` | `0` | `0` |
| **E6** | `npx vitest run src/tests/unit/cash/P12MockDataRemediation.test.ts src/tests/unit/workspace/WorkspaceRemediation.test.ts` | `17` | `16` | `1` *(préexistant prouvé)* | `1` |
| **E4 & E7** | `npx firebase-tools emulators:exec --only firestore --project finops-gate17d2fr-rules-test "npx vitest run --environment node --no-file-parallelism src/tests/unit/security/Gate17D2FRFirestoreEmulator.test.ts src/tests/unit/security/Gate17D2CR2EmployeeOwnPayrollEmulator.test.ts src/tests/unit/security/Gate17BFirestoreRulesEmulator.test.ts"` (OpenJDK 21) | `14` | `14` | `0` | `0` |
| **E8** | `npx tsc --noEmit` | — | — | — | `0` |
| **E9** | `npm run build` | — | — | — | `0` |
| **E10** | `git diff --check` | — | — | — | `0` |

**Preuve de préexistence (`P12MockDataRemediation.test.ts` Test 5) :** `git diff 450a7eef5f5b5a141d6503b96f262a3a39351ba5 -- src/data.ts src/tests/unit/cash/P12MockDataRemediation.test.ts` est **vide** (échec préexistant de comparaison de séparateur de chemin Windows `src\data.ts` vs `src/data.ts` ; Tests 1–4 de `P12MockDataRemediation.test.ts` sont `4/4 PASS`).

---

## 8. Résultats Firestore Emulator

- `Gate17D2FRFirestoreEmulator.test.ts` : **4/4 PASS** (`OWNER`, `ACCOUNTANT`, `AUDITOR`, `JUNIOR_TELLER`, `MASTER_HEAD_TELLER`, `EMPLOYEE`, isolation cross-tenant `biz_a`/`biz_b`).
- `Gate17D2CR2EmployeeOwnPayrollEmulator.test.ts` : **7/7 PASS** (non-régression `payroll.view_own`).
- `Gate17BFirestoreRulesEmulator.test.ts` : **3/3 PASS** (non-régression analytics/snapshots/invoices).

---

## 9. Résultats TypeScript et build

- `npx tsc --noEmit` : **PASS (`exit 0`, 0 erreur)**.
- `npm run build` : **PASS (`exit 0`, `dist/` + `dist/server.cjs` + `api/_server.cjs` générés)**.

---

## 10. Risques résiduels

- Les 4 rôles Teller en `CashConsole` conservent leurs caisses, coffres, opérations, transferts, branches, départements et propre fiche employé ; en revanche, pour une action administrative d'affectation d'un *autre* employé à une caisse, le rôle doit posséder `canListAll` (ex. `OWNER`/`MANAGER`) ou passer par un endpoint backend dédié.
- Les nouvelles `firestore.rules` du commit `51ea3fe` restent non déployées en Production (déploiement distinct ultérieur).

---

## 11. Points nécessitant une décision architecturale ultérieure

- Si `HEAD_TELLER` ou `MASTER_HEAD_TELLER` doit assigner d'autres caissiers à une caisse dans `CashConsole` sans accès à l'annuaire RH complet `employees`, exposer un endpoint backend dédié renvoyant exclusivement `{ id, name, branchId, role }` des caissiers éligibles de la même branche.
- Aligner ultérieurement `DIRECTOR` / `HR_MANAGER` si un accès RH/GL tenant-wide est souhaité dans `firestore.rules`.

---

## 12. Changeset local proposé pour le prochain audit indépendant

Exactement **13 fichiers** (11 modifiés + 2 nouveaux tests listés en Section 3), hors rapports Markdown locaux.

---

`GATE 17D.2F-R — LOCAL REMEDIATION COMPLETED`

- Aucun `git add`, aucun commit, aucun push, aucun déploiement et aucun test authentifié Production n'ont été exécutés.
- **Toute publication (audit indépendant, staging, commit, push ou déploiement) nécessite une autorisation distincte et explicite.**
