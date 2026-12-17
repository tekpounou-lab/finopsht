# FINOPS ERP — GATE 17D.2F-R2 : RÉCONCILIATION INDÉPENDANTE STRICT READ-ONLY

**Date :** 2026-12-16  
**Mode :** STRICT READ-ONLY (aucun fichier source, test, règle Firestore ou configuration modifié)  
**Baseline vérifiée :** `450a7eef5f5b5a141d6503b96f262a3a39351ba5` (`main`)

---

## 1. Verdict

**VERDICT : `PASS`**  
*(0 anomalie P0, 0 anomalie P1, cohérence RBAC démontrée sur les 3 couches, protection individuelle des 4 rôles Teller vérifiée, `firestore.rules` / `firestore.indexes.json` / `firebase.json` 100 % intacts ; 2 observations P2 non bloquantes et 1 observation P3 documentées en Section 13. Rappel : un PASS local/Emulator ne constitue pas une validation authentifiée Production.)*

---

## 2. Baseline Git (Phase 0)

| Contrôle | Valeur vérifiée indépendamment | Statut |
|---|---|---|
| Branche | `main` | PASS |
| `HEAD` local | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | PASS |
| `origin/main` | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | PASS |
| Index staged | Vide (`git diff --cached --name-only` vide) | PASS |
| `git diff --check` | `exit 0` (0 erreur) | PASS |
| Statistiques recalculées | `11 files changed, 211 insertions(+), 79 deletions(-)` + `2` nouveaux tests = **13 fichiers exacts** | PASS |
| Fichiers protégés (`firestore.rules`, `firestore.indexes.json`, `firebase.json`) | `git diff 450a7eef -- ...` vide (**INTACTS**) | PASS |

---

## 3. Liste exacte des 13 fichiers du changeset

**Modifiés (11) :**
1. `src/components/cash/CashConsole.tsx` (`+3/-2`)
2. `src/components/ledger/BulkTransactionImportDialog.tsx` (`+18/-16`)
3. `src/components/org/components/OrganizationBulkImportModal.tsx` (`+5/-1`)
4. `src/contexts/BusinessContext.tsx` (`+61/-32`)
5. `src/hooks/useRealtimeEnterpriseSync.ts` (`+8/-7`)
6. `src/repositories/CashManagementRepository.ts` (`+15/-8`)
7. `src/repositories/EmployeeRepository.ts` (`+22/-3`)
8. `src/repositories/LedgerRepository.ts` (`+2/-1`)
9. `src/services/PermissionService.ts` (`+55/-3`)
10. `src/services/security/SubscriptionAccessControl.ts` (`+1/-1`)
11. `src/tests/unit/security/Gate15AFinancialDataReliability.test.ts` (`+20/-6`)

**Créés (2) :**
12. `src/tests/unit/security/Gate17D2FRRemediation.test.ts`
13. `src/tests/unit/security/Gate17D2FRFirestoreEmulator.test.ts`

*(Hors changeset applicatif : rapports Markdown `FINOPS_GATE17D2*.md` non suivis à la racine.)*

---

## 4. Analyse des quatre scopes `BusinessContext` (Phase A)

Vérification directe de `resolveBusinessContextScopes()` (`BusinessContext.tsx:53–84`) et des 18 collections montées contre `firestore.rules` :

| Scope `BusinessContext` | Collections rattachées | Règle Firestore vérifiée | Cohérence |
|---|---|---|---|
| `hrPayrollBusinessId` (`isTenantPayrollOrHrReaderRole`) | `salary_advances` (`L2269`), `payroll_bonuses` (`L2249`), `payroll_deductions` (`L2229`), `payroll_cycles` (`L2047`) | `isTenantPayrollOrHrReader \|\| isSelfEmployeeRecord` | **EXACT 1:1** |
| `hrPayrollBusinessId` (`isTenantPayrollOrHrReaderRole`) | `overtime_requests` (`L2170`), `absence_events` (`L2179`), `payroll_inputs_snapshots` (`L2217`), `salary_structures` (`L2204`), `payroll_profiles` (`L2210`), `compensation_models` (`L1910`), `payroll_policies` (`L1916`) | `isTenantScoped` | **COMPATIBLE** (frontend plus strict, zéro erreur) |
| `adminManagerBusinessId` (`isTenantAdminOrManagerRole`) | `invitations` (`L1330`) | `isTenantAdminOrManager \|\| own email` | **EXACT 1:1** (`ACCOUNTANT`/`AUDITOR`/`HR_PAYROLL` exclus) |
| `analyticsReaderBusinessId` (`isTenantAnalyticsReaderRole`) | `invoices` (`L2593`) | `isTenantAnalyticsReader` | **EXACT 1:1** |
| `analyticsReaderBusinessId` (`isTenantAnalyticsReaderRole`) | `events` (`L1636`), `forensic_logs` (`L766`), `role_profiles` (`L1922`), `branch_department_links` (`L1710`) | `isTenantScoped` (vérifié directement : tous les rôles de `isTenantAnalyticsReaderRole` sont autorisés côté Firestore) | **COMPATIBLE** (aucun rejet `permission-denied`, zéro listener inutile pour Tellers/EMPLOYEE) |
| `ledgerBusinessId` (`canMountGlobalLedgerListener`) | `ledger_transactions` (`L1580`) | `canReadLedgerTransaction` ∩ `accounting.view` ∩ `SubscriptionAccessControl` | **EXACT 3-COUCHES** |

**Listeners self-scoped / opérationnels employés & Tellers :** `employees` (`useEmployees`), `attendance_records` (`useAttendanceRecords`), `leaves`, `employeeContracts`, `shifts`, `payslips`, `employeeBadges`, `attendanceRules`, `branches`, `departments` et `payrollRecords` (`payroll.view_own`) reçoivent toujours `activeBusinessId` et restent pleinement fonctionnels.

---

## 5. Matrice RBAC complète (19 rôles)

| Rôle | `hrPayrollBusinessId` | `adminManagerBusinessId` (`invitations`) | `analyticsReaderBusinessId` (`invoices`) | `ledgerBusinessId` (`ledger_transactions`) | `EmployeeRepository.canListAll` |
|---|---|---|---|---|---|
| `OWNER` | Autorisé | Autorisé | Autorisé | Autorisé | Autorisé |
| `OWNER_ADMIN` | Autorisé | Autorisé | Autorisé | Autorisé | Autorisé |
| `SUPER_ADMIN` | Autorisé | Autorisé | Autorisé | Autorisé | Autorisé |
| `ADMIN` | Autorisé | Autorisé | Autorisé | Autorisé | Autorisé |
| `MANAGER` | Autorisé | Autorisé | Autorisé | Autorisé | Autorisé |
| `ACCOUNTANT` | Autorisé | **Refusé** | Autorisé | Autorisé | Autorisé |
| `AUDITOR` | Autorisé | **Refusé** | Autorisé | Autorisé | Autorisé |
| `HR_PAYROLL` | Autorisé | **Refusé** | Autorisé | **Refusé** | Autorisé |
| `DIRECTOR` | **Refusé** | **Refusé** | Autorisé | **Refusé** | **Refusé** |
| `HR_MANAGER` | **Refusé** | **Refusé** | Autorisé | **Refusé** | **Refusé** |
| `EMPLOYEE` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |
| `JUNIOR_TELLER` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |
| `SENIOR_TELLER` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |
| `HEAD_TELLER` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |
| `MASTER_HEAD_TELLER` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |
| `null` / `undefined` / `""` / inconnu | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |

---

## 6. Vérification de `PermissionService.ts` (Phase B)

- **`OWNER_ADMIN` :** ajouté à `VALID_NON_SUPER_ROLES`, `accounting.view` et `hasRoleModuleAccess` (`L1344`), strictement **après** les barrières `PLATFORM_CAPABILITIES` (`L669`), `SUPER_ADMIN_SYSTEM_MODULES` (`L1320`) et plan/feature flags (`L1326–1339`). Aucune élévation vers `SUPER_ADMIN`.
- **`HR_PAYROLL` :** ajouté à `VALID_NON_SUPER_ROLES` ; ne figure dans aucune allowlist `ADMIN`/`MANAGER`/`OWNER` (`TENANT_ADMIN_OR_MANAGER_ROLES` et `GLOBAL_LEDGER_LISTENER_ROLES` l'excluent).
- **`ACCOUNTANT` / `AUDITOR` :** aucun héritage de `MANAGER` ou `OWNER` ; `AUDITOR` reste strictement read-only (`AUDITOR_MUTATION_CAPS`).
- **Rôles inconnus/absents :** fail-closed (`L681–702`).

---

## 7. Vérification du Grand Livre (Phase C)

- `GLOBAL_LEDGER_LISTENER_ROLES` (`useRealtimeEnterpriseSync.ts:14–22`) = `{SUPER_ADMIN, OWNER, OWNER_ADMIN, ADMIN, MANAGER, ACCOUNTANT, AUDITOR}`, intersection exacte de `PermissionService.can("accounting.view")`, `SubscriptionAccessControl.ts:64` et `firestore.rules:1566–1570`.
- `classifyLedgerReadError()` (`LedgerRepository.ts:205–242`) distingue correctement `PERMISSION_DENIED` (y compris `"access denied"`), `UNAUTHENTICATED`, `NETWORK` et `UNEXPECTED` (`failed-precondition`), sans jamais masquer un refus d'accès par un tableau vide ou des données simulées (`ConnectedFinanceLedger.tsx:74–98`).

---

## 8. Vérification `EmployeeRepository.canListAll` (Phase D)

- Tous les appelants non-test de `EmployeeRepository.listAll` ont été recensés et vérifiés : `CashConsole.tsx:827`, `CashManagementRepository.ts:357`, `BulkTransactionImportDialog.tsx:292, 377, 517`, `OrganizationBulkImportModal.tsx:364`.
- Dans `EmployeeRepository.ts:606–630`, `canListAll()` est fail-closed et `listAll()` rejette `MISSING_BUSINESS_ID` ou `PERMISSION_DENIED` **avant** tout appel `getDocs`.
- **Observations indépendantes P2-01 et P2-02** documentées en Section 13 concernant `CashManagementRepository.ts:351–354` et les appels secondaires de bulk import.

---

## 9. Protection individuelle des quatre rôles Teller (Phase E)

| Rôle Teller | `cash.operate` | `cash.transfer` | `cash.supervise` | `attendance.record_self` | Propre fiche `employees` & branches/depts | `transfer.approve` / `reject` | HR/invitations/annuaire/GL global |
|---|---|---|---|---|---|---|---|
| `JUNIOR_TELLER` | **Autorisé** | Refusé | Refusé | **Autorisé** | **Préservé** | **Refusé** | **Refusé** |
| `SENIOR_TELLER` | **Autorisé** | **Autorisé** | Refusé | **Autorisé** | **Préservé** | **Refusé** | **Refusé** |
| `HEAD_TELLER` | **Autorisé** | **Autorisé** | **Autorisé** | **Autorisé** | **Préservé** | **Refusé** | **Refusé** |
| `MASTER_HEAD_TELLER` | **Autorisé** | **Autorisé** | **Autorisé** | **Autorisé** | **Préservé** | **`false` / `false`** | **Refusé** |

---

## 10. Analyse des tests et réconciliation du 105/106 (Phase F)

- Recalcul exact : `10` (`Gate17D2FRRemediation`) + `34` (`RbacStep1` + `Gate17D0R` + `Gate15D`) + `11` (`Gate17D2CR2EmployeeOwnPayroll`) + `20` (`Gate15A` + `Gate17B`) + `14` (Firestore Emulator : `4` + `7` + `3`) + `16` (`WorkspaceRemediation` `12/12` + `P12MockDataRemediation` `4/5`) = **`105 PASS / 106`**.
- **Preuve indépendante de l'unique échec (`P12MockDataRemediation.test.ts:193`) :** à la ligne `182`, le filtre `!fp.endsWith("src/data.ts")` échoue sous Windows où `path.join` produit `...\src\data.ts` (antislash). `git diff 450a7eef -- src/data.ts src/tests/unit/cash/P12MockDataRemediation.test.ts` est vide → **échec 100 % préexistant, sans lien avec Gate 17D.2F-R**.
- Les mocks ESM `mockGetDocs` dans `Gate17D2FRRemediation.test.ts` prouvent réellement l'absence d'appel `getDocs` pour les rôles refusés et `businessId` manquant.

---

## 11. Vérification des fichiers protégés

- `firestore.rules`, `firestore.indexes.json`, `firebase.json` : **0 octet modifié** par rapport à `450a7eef5f5b5a141d6503b96f262a3a39351ba5`.

---

## 12. Régressions éventuelles (Phase G)

- **Gate 17D.2C-R2 (`payroll.view_own`) :** `11/11` unitaires + `7/7` Emulator PASS — aucune régression.
- **Gate 17B (`business_snapshots` / `invoices`) :** `3/3` Emulator + `4/4` `Gate17D0R` PASS — aucune régression.
- **Gate 15A / 15D / 16A / transferts internes / isolation tenant :** aucune régression détectée.

---

## 13. Anomalies classées P0 / P1 / P2 / P3

- **P0 :** aucune (`0`).
- **P1 :** aucune (`0`).
- **P2-01 (Risque architectural / défensif — non bloquant en Production) :** dans `src/repositories/CashManagementRepository.ts:351–354`, `typeof EmployeeRepository.canListAll === "function" ? EmployeeRepository.canListAll() : true` utilise un repli fail-open (`: true`) uniquement destiné aux mocks partiels de test, et `autoProvisionTillsForBusiness` ne prend pas de paramètre `actorRole` explicite (si `canListAll()` vaut `false` et `initialEmployees` est vide, `candidateEmployees` reste `[]` sans erreur explicite). En Production, `EmployeeRepository.canListAll` est toujours défini et `EmployeeRepository.listAll` rejette aussi avant `getDocs` → aucune fuite possible.
- **P2-02 (UX — non bloquant) :** dans `BulkTransactionImportDialog.tsx:375, 515` et `OrganizationBulkImportModal.tsx:362`, un rôle non autorisé à `canListAll()` ne déclenche pas de toast d'indisponibilité explicite sur ces chemins secondaires (seul `BulkTransactionImportDialog.tsx:287` l'affiche).
- **P3-01 (Couverture Emulator) :** `Gate17D2FRFirestoreEmulator.test.ts` teste `JUNIOR_TELLER` et `MASTER_HEAD_TELLER` en Emulator (les 4 Tellers étant couverts individuellement dans `Gate17D2FRRemediation.test.ts`).

---

## 14. Recommandation pour le prochain gate

- Le changeset local des **13 fichiers** est **prêt pour une autorisation distincte de staging sélectif et commit local** (optionnellement après durcissement mineur de P2-01 `: false` si souhaité, sans obligation bloquante), suivi du push/déploiement Vercel Production et d'une **validation authentifiée supervisée Production** par rôle.

---

`GATE 17D.2F-R2 — INDEPENDENT STRICT READ-ONLY AUDIT COMPLETED`

- Aucune remédiation, aucun staging, aucun commit, aucun push et aucun déploiement n'ont été exécutés.
- Toute publication nécessitera une autorisation distincte et explicite.
