# FINOPS ERP — GATE 17D.2C-R2 : EMPLOYEE OWN PAYROLL ACCESS REMEDIATION REPORT

**Date :** 2026-12-16  
**Mode :** LOCAL-ONLY — CONTROLLED REMEDIATION  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht` (`main`)

---

## 1. Verdict final

**VERDICT : `PASS` (REMÉDIATION LOCALE COMPLÈTE ET CERTIFIÉE — PRÊTE POUR REVUE / INTÉGRATION DISTINCTE)**

- Les deux causes racines P1 identifiées au Gate 17D.2C-R1 sont intégralement corrigées sans élargir `payroll.view`, sans accorder d'accès global à `EMPLOYEE` et sans accorder aucun nouveau privilège aux caissiers.
- **86/87** tests exécutés sont `PASS` (dont **11/11** tests ciblés Gate 17D.2C-R2, **46/46** tests RBAC/`SubscriptionAccessControl`, **10/10** tests Firestore Emulator OpenJDK 21 sur les règles existantes intactes, **11/11** tests scellement/réversion paie ; 1 échec préexistant dans `Gate10SecurityAndPayrollRemediation.test.ts:343` lié au refactoring Gate 14C de `ledger_transactions`, hors périmètre).
- `npx tsc --noEmit` : **PASS (`exit 0`)**.
- `npm run build` : **PASS (`exit 0`)**.
- `git diff --check` : **PASS (`exit 0`)**.
- Fichiers protégés (`firestore.rules`, `firestore.indexes.json`, `firebase.json`) : **100 % INTACTS**.

---

## 2. SHA Git initial et final

| Paramètre | Initial (Phase 0) | Final (Phase 7) |
|---|---|---|
| Branche | `main` | `main` |
| `HEAD` local | `51ea3fef1a83e678db025d73fcb60ebd5868151c` | `51ea3fef1a83e678db025d73fcb60ebd5868151c` |
| `origin/main` | `51ea3fef1a83e678db025d73fcb60ebd5868151c` | `51ea3fef1a83e678db025d73fcb60ebd5868151c` |
| Index staged | Vide | Vide (aucun `git add`, commit ou push) |

---

## 3. Causes racines corrigées

1. **Gatekeeper frontend aveugle au scope (`SubscriptionAccessControl.ts` + `realtimeManager.ts` + `useRealtimeSubscription.ts` + `useRepositories.ts`) :**
   - Auparavant, toute souscription sur `payroll_records` exigeait globalement `payroll.view`, bloquant `EMPLOYEE` avant Firestore.
   - Désormais, une capacité dédiée `payroll.view_own` est introduite dans `PermissionService.ts`, et `SubscriptionAccessControl.evaluateSubscription()` vérifie un contexte explicite `SelfScopedSubscriptionContext` dérivé des filtres réels de la requête Firestore (sans jamais faire confiance au préfixe de clé).
   - De plus, `emp_payroll_records` a été ajouté à `COLLECTION_PERMISSIONS` afin d'interdire tout contournement par préfixe de clé.
   - Si le rôle est manquant, vide ou invalide, `SubscriptionAccessControl` échoue désormais **fail-closed** (plus de fallback silencieux vers `"EMPLOYEE"`).
2. **Souscription redondante non filtrée dans `MyPayrollSection.tsx` :**
   - La seconde souscription `emp_payroll_records:${bizId}:${employee.id}` qui interrogeait `payroll_records` avec `limit(300)` sans `where("employeeId", "==", ...)` a été **supprimée**.
   - `MyPayrollSection` consomme désormais exclusivement les données auto-scopées déjà fournies par `BusinessContext` → `usePayrollRecords`, supprimant le double listener et l'erreur Firestore `Missing or insufficient permissions`.
3. **Liaison identité ↔ employé (`useRepositories.ts`) :**
   - `usePayrollRecords` ne retombe plus sur `identity.user_uid` en l'absence d'un `employeeId` fiable (`emp_default`, `""`, `"undefined"`, `"null"`).
   - Si un `EMPLOYEE` authentifié n'a pas de liaison employé fiable, le hook échoue **fail-closed** (`enabled: false`), journalise un avertissement sans PII via `logger.warn`, et n'ouvre aucune souscription.

---

## 4. Architecture du scope personnel

Une souscription personnelle `payroll_records` pour un rôle ne disposant pas de `payroll.view` n'est autorisée que si **toutes** les conditions suivantes sont réunies simultanément (`SubscriptionAccessControl.ts`) :

1. Identité Firebase authentifiée (`isAuthenticated === true`).
2. Rôle valide, non-caissier, autorisé à `payroll.view_own` (ex. `EMPLOYEE`).
3. Identifiant employé lié valide (`actorEmployeeId` non vide et différent de `emp_default`, `undefined`, `null`, `ALL`, `GLOBAL`).
4. Filtre Firestore effectif `employeeId == actorEmployeeId` (vérifié dans `useRealtimeSubscription.ts` sur le tableau réel `filters`).
5. Filtre Firestore effectif `business_id == requestedBusinessId` et égal à `activeUserBusinessId` (isolation multi-tenant stricte).
6. Aucun accès global ou multi-employés.

**Autorité serveur inchangée :** `firestore.rules` (`match /payroll_records/{recordId}`, L1929–1943) demeure l'unique frontière de sécurité autoritaire côté serveur.

---

## 5. Matrice des capacités et rôles

| Rôle | `payroll.view` (global) | `payroll.view_own` (personnel) | `payroll.calculate` / `approve` / `lock` | Souscription `payroll_records` globale | Souscription `payroll_records` auto-scopée |
|---|---|---|---|---|---|
| `EMPLOYEE` | **Refusé** | **Autorisé** | **Refusé** | **Refusé** | **Autorisé** (si `employeeId` + `business_id` valides) |
| `JUNIOR_TELLER` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |
| `SENIOR_TELLER` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |
| `HEAD_TELLER` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |
| `MASTER_HEAD_TELLER` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |
| `OWNER` / `MANAGER` | **Inchangé (Autorisé)** | Autorisé | Inchangé | **Inchangé (Autorisé)** | Autorisé |
| `ACCOUNTANT` | **Inchangé (Autorisé)** | Autorisé | Inchangé (`calculate` refusé) | **Inchangé (Autorisé)** | Autorisé |
| `AUDITOR` | **Inchangé (Autorisé)** | Autorisé | **Refusé (read-only)** | **Inchangé** | Autorisé |
| Rôle inconnu / `null` / `GUEST` | **Refusé** | **Refusé** | **Refusé** | **Refusé** | **Refusé** |

---

## 6. Fichiers modifiés et créés (Audit du Changeset)

**Inventaire exact :** `6` fichiers applicatifs modifiés, `2` fichiers de tests créés, `0` fichier supprimé (+ ce rapport Markdown).

### Fichiers modifiés (6)
1. `src/services/PermissionService.ts` (+10/-0 — L98–99, L774–775, L981–989) : ajout `payroll.view_own` à `TENANT_ERP_CAPABILITIES`, exclusion explicite dans `TELLER_DENIED_CAPABILITIES`, résolution dédiée dans `can()`.
2. `src/services/security/SubscriptionAccessControl.ts` (+95/-4 — L6–60, L88–202) : interface `SelfScopedSubscriptionContext`, ajout de `emp_payroll_records` à `COLLECTION_PERMISSIONS`, fail-closed sur rôle manquant/invalide, vérification complète du scope personnel.
3. `src/services/firestore/realtimeManager.ts` (+14/-5 — L6–7, L50–85) : transmission de `activeUserBusinessId` (`PermissionService.getBusinessId()`) et `scopeContext` à `SubscriptionAccessControl.evaluateSubscription`.
4. `src/hooks/useRealtimeSubscription.ts` (+29/-2 — L17–18, L37–40, L107–109, L193–215, L251–266, L305–307) : option `selfScopedPayroll` et dérivation de `effectiveScopeContext` depuis les filtres Firestore réels.
5. `src/hooks/useRepositories.ts` (+42/-16 — L35–36, L234–302) : durcissement de `usePayrollRecords` avec liaison employé fiable, fail-closed + log sans PII si non lié, et passage explicite de `selfScopedPayroll`.
6. `src/pages/employee/components/MyPayrollSection.tsx` (+5/-41 — L1, L31–34, L55–68) : suppression du listener redondant non filtré `emp_payroll_records`.

### Fichiers de tests créés (2)
1. `src/tests/unit/security/Gate17D2CR2EmployeeOwnPayroll.test.ts` — 11 tests couvrant les 15 scénarios RBAC/scope + vérification statique de `MyPayrollSection.tsx`.
2. `src/tests/unit/security/Gate17D2CR2EmployeeOwnPayrollEmulator.test.ts` — 7 tests Firestore Emulator sur les règles existantes intactes.

---

## 7. Tests exécutés et résultats détaillés (Ordre séquentiel)

| Étape | Commande | Résultat | Détails |
|---|---|---|---|
| **1** | `npx vitest run src/tests/unit/security/Gate17D2CR2EmployeeOwnPayroll.test.ts` | **PASS (11/11)** | Tous les 15 scénarios RBAC + vérification absence double listener |
| **2** | `npx vitest run src/tests/unit/security/RbacStep1PermissionMatrices.test.ts src/tests/unit/workspace/WorkspaceRemediation.test.ts src/tests/unit/security/Gate15DEmployeeWorkspaceAndQrExport.test.ts src/tests/unit/security/Gate17D0RCompatibilityRemediation.test.ts` | **PASS (46/46)** | `18/18` + `12/12` + `12/12` + `4/4` |
| **3** | `npx vitest run src/tests/unit/workspace/Gate10SecurityAndPayrollRemediation.test.ts src/tests/unit/security/P0212PayrollSealingSecurity.test.ts src/tests/unit/security/P0211PayrollReversalSecurity.test.ts` | **19/20 PASS** | `P0212` (`6/6`), `P0211` (`5/5`), `Gate10` (`8/9` — 1 échec préexistant L343 sur `ledger_transactions` refactorisé en Gate 14C, hors périmètre) |
| **4** | `npx firebase-tools emulators:exec --only firestore --project finops-gate17d2cr2-payroll-test "npx vitest run --environment node --no-file-parallelism src/tests/unit/security/Gate17D2CR2EmployeeOwnPayrollEmulator.test.ts src/tests/unit/security/Gate17BFirestoreRulesEmulator.test.ts"` (OpenJDK 21) | **PASS (10/10)** | `Gate17D2CR2EmployeeOwnPayrollEmulator` (`7/7`) + `Gate17BFirestoreRulesEmulator` (`3/3`) |
| **5** | `npx tsc --noEmit` | **PASS (`exit 0`)** | 0 erreur TypeScript |
| **6** | `npm run build` | **PASS (`exit 0`)** | `vite build` + `dist/server.cjs` + `api/_server.cjs` |
| **7** | `git diff --check` | **PASS (`exit 0`)** | 0 erreur d'espacement ou de marqueur de conflit |
| **8–10** | Audit du diff, fichiers protégés et scan secrets | **PASS** | `SECRET_HITS=0`, `PROTECTED=` vide |

---

## 8. Résultats Firestore Emulator (Règles existantes intactes)

Exécution réelle sur Firestore Emulator (`127.0.0.1:8088`, OpenJDK 21) avec `firestore.rules` strictement non modifié :

1. `EMPLOYEE` lisant sa propre fiche (`getDoc` + `list` filtré `business_id` + `employeeId`) : **AUTORISÉ (`PASS`)**
2. `EMPLOYEE` lisant la fiche d'un autre employé (`getDoc` + `list`) : **REFUSÉ (`PASS`)**
3. `EMPLOYEE` lisant une fiche d'un autre tenant (`getDoc` + `list`) : **REFUSÉ (`PASS`)**
4. `EMPLOYEE` sans `employeeId` lié (`users/{uid}` sans `employeeId`, token sans `employeeId`) : **REFUSÉ (`PASS`)**
5. `OWNER` consultant plusieurs fiches de son tenant : **AUTORISÉ (`PASS`)** (autre tenant : **REFUSÉ (`PASS`)**)
6. `JUNIOR_TELLER` tentant une lecture globale ou la fiche d'un autre employé : **REFUSÉ (`PASS`)**
7. `EMPLOYEE` exécutant une requête directe sans filtre `employeeId` (`limit(300)`) : **REFUSÉ (`PASS`)**

**Conclusion Emulator :** Les règles Firestore actuelles permettent déjà l'accès personnel sûr de `EMPLOYEE` à ses propres fiches de paie dès lors que la requête client est correctement filtrée et que `users/{uid}.employeeId` (ou le custom claim `employeeId`) est renseigné. Aucune modification de `firestore.rules` n'est nécessaire pour cette correction.

---

## 9. Vérification des protections inter-employés et inter-tenants

- **Inter-employés :** vérifiée à deux niveaux (gatekeeper `actorEmployeeId === queryEmployeeIdFilter` + Firestore Rules `isSelfEmployeeRecord`).
- **Inter-tenants :** vérifiée à deux niveaux (gatekeeper `queryBusinessIdFilter === requestedBusinessId === activeUserBusinessId` + Firestore Rules `isTenantScoped`).
- **Contournement de préfixe :** bloqué (`emp_payroll_records` ajouté à `COLLECTION_PERMISSIONS`).

---

## 10. Analyse des régressions potentielles

- **Calcul, validation, approbation, scellement et réversion de paie :** aucun fichier métier de calcul/scellement/réversion modifié ; suites `P0212` (`6/6`) et `P0211` (`5/5`) et alignement `PayrollService` (`Gate10`) tous `PASS`.
- **`OWNER` / `MANAGER` / `ACCOUNTANT` / `AUDITOR` :** permissions `payroll.view` strictement identiques ; `canReadAllHrPayrollInTenant()` dans `useRepositories.ts` inchangé.
- **Caissiers :** `TELLER_DENIED_CAPABILITIES` + `TELLER_ROLES` bloquent explicitement `payroll.view` et `payroll.view_own`.
- **Hors `BusinessProvider` (`MyPayrollSection`) :** vérifié par `Gate15DEmployeeWorkspaceAndQrExport.test.ts` (`12/12 PASS`).

---

## 11. Anomalies résiduelles et points hors périmètre

1. **P2 exclu par consigne (`firestore.rules:339`) :** `request.auth.token.get('email_verified', true)` n'a pas été modifié (conformément à l'interdiction explicite de Gate 17D.2C-R2). À traiter dans une gate dédiée ultérieure.
2. **Cohérence de liaison des données en Production :** si certains comptes `EMPLOYEE` existants en Production n'ont pas `employeeId` renseigné dans `users/{uid}` (ou en custom claim), `usePayrollRecords` et `firestore.rules` échoueront **fail-closed** (zéro fuite, mais paie personnelle non visible jusqu'à réconciliation de `users/{uid}.employeeId` via une phase distincte).
3. **Test préexistant `Gate10SecurityAndPayrollRemediation.test.ts:343` :** assertion textuelle obsolète sur `ledger_transactions` suite au refactoring Gate 14C (`canReadLedgerTransaction`), sans lien avec Gate 17D.2C-R2.

---

## 12. Fichiers protégés vérifiés

| Fichier | Statut Git | Résultat |
|---|---|---|
| `firestore.rules` | Non modifié | **INTACT** |
| `firestore.indexes.json` | Non modifié | **INTACT** |
| `firebase.json` | Non modifié | **INTACT** |

---

## 13. Confirmation d'absence d'action Production & Stop-Gate

- **Aucune** connexion ou requête authentifiée Production exécutée.
- **Aucune** écriture Firestore Production, création/modification de compte ou donnée métier.
- **Aucun** `git add`, commit, push, merge ou rebase.
- **Aucun** déploiement Vercel, Firebase, Firestore Rules, Storage ou Functions.
- **Gate 17D.2D non démarrée.** Arrêt conforme au stop-gate en attente d'une autorisation distincte.
