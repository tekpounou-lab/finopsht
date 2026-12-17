# FINOPS ERP — GATE 14B : FIRESTORE SECURITY RULES PRODUCTION AUDIT & IDENTITY READINESS REPORT

**Date :** 15 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**SHA Git (`HEAD == origin/main`) :** `b8b4201bc9a58fff23c652832607aa24add5118b`  
**Projet Firebase / Base :** `finopsht` (`231531725507`) / `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`  
**Index Production :** `64/64 READY` (inchangés depuis Gate 14A)  
**Verdict final :** **`FAILED`** — **NE PAS DÉPLOYER `firestore.rules` EN L'ÉTAT** *(aucune faille P0 d'exposition inter-tenant ou d'escalade de privilèges détectée, mais 1 défaut bloquant d'exécution des règles sur `ledger_transactions` — dépassement de la limite Firestore de 1000 expressions — bloquant `AUDITOR`, les rôles caisse et `EMPLOYEE` en lecture)*

---

## 1. Résumé de l'architecture des règles (Phases 1 & 2 — READ-ONLY)

- **Volume :** `firestore.rules` compte `2 700` lignes (`+444 / -139` depuis `f76d3df`, correspondant aux durcissements Gate 12).
- **Durcissements Gate 12 confirmés positifs :**
  - Fermeture complète des écritures client (`allow create, update, delete: if false`) sur `attendance_justifications`, `employee_badges`, `attendance_records`, `attendance_logs`, `attendance_sessions`, `attendance_events`, `attendance`, `attendance_status`, `attendance_idempotency`, `payslips`, `expense_claims`, `workspace_settings_history`, `businesses/{id}/settings/(workspace_controls|tax_config|payroll_policies)`, `ledger_transactions`, `internal_transfers`, `cash_tills`, `branch_safes`.
  - Restriction stricte de lecture (`canReadTenantAttendance`, `canReadEmployeeBadge`, `isSelfEmployeeRecord`) empêchant un employé de lire la présence, le badge, les justificatifs, les fiches de paie ou les contrats d'un collègue.
  - Exigence `request.auth.token.get('email_verified', true) == true` sur le matching par email dans `isSelfEmployeeRecord()` (L320/L333) et `isSuperAdmin()` (L23).
  - Protection des cycles de paie scellés (`SEALED`, `PAID`, `LOCKED`) contre toute modification/suppression client.
  - Séparation stricte `SUPER_ADMIN` vs `OWNER` (ex. `businesses/{id}/settings/features` réservé à `SUPER_ADMIN`).
- **Défaut bloquant découvert en dynamique sur Firestore Emulator :**
  - Dans `match /ledger_transactions/{txId}` (`firestore.rules:1534-1554`), l'évaluation enchaîne **4 appels redondants** à `getBusinessId(resource.data)` + `isTenantScoped()` + `isTenantFinanceOrManager()` + `isTenantAuditor()` + `isTenantCashOperator()` + `isSelfEmployeeRecord()`. Chaque helper ré-évalue `hasConsistentTenantFields()`, `isSuperAdmin()`, `isDocBusinessOwner()` et `hasTokenOrProfileTenant()`.
  - Pour tout rôle qui ne court-circuite pas sur `isTenantFinanceOrManager()` — notamment **`AUDITOR`**, **`JUNIOR_TELLER` / `SENIOR_TELLER` / `HEAD_TELLER` / `MASTER_HEAD_TELLER`** et **`EMPLOYEE`** — l'évaluateur CEL de Firestore atteint la **limite dure de 1 000 expressions** et rejette la requête (`Unable to evaluate the expression as the maximum of 1000 expressions to evaluate has been reached. for 'get' @ L1535`).

---

## 2. Audit READ-ONLY des identités Production — Statistiques agrégées (Phase 3)

Audit exécuté en lecture seule sur la base Production `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` (`firestore_list_documents` avec masque strictement non-PII) et Firebase Auth (`auth_get_users`), **sans aucun affichage d'email, UID, nom ou donnée personnelle**.

### 2.1 Utilisateurs Firestore (`users/{uid}`) et correspondance `employees/{empId}`

| Métrique agrégée | Valeur |
|---|---|
| Nombre total de documents `users/{uid}` | **15** |
| Comptes `SUPER_ADMIN` (distincts des tenants) | **1** |
| Utilisateurs tenant actifs avec `users/{uid}.employeeId` valide et correspondant à un document `employees/{empId}` du même tenant | **10** (`2 OWNER`, `1 MANAGER`, `1 SUPERVISOR`, `1 JUNIOR_TELLER`, `5 EMPLOYEE`) |
| Utilisateurs tenant actifs sans `employeeId` | **0** |
| Utilisateurs tenant avec `employeeId` pointant vers un document `employees` inexistant | **0** |
| Correspondances incohérentes inter-tenants (`business_id` divergent) | **0** |
| Correspondances incohérentes `firebase_uid` | **0** |
| Documents `users/{uid}` vides / inclassables (stubs sans `role`, `business_id` ni `employeeId`) | **4** *(sans accès tenant sous les règles)* |

### 2.2 Documents `employees/{empId}` Production

| Métrique agrégée | Valeur |
|---|---|
| Nombre total de documents `employees` | **29** (`29/29 ACTIVE`) |
| Employés liés à un compte Firebase Auth (`firebase_uid` présent) | **10** |
| Employés sans compte applicatif (`firebase_uid` absent — profils RH/kiosque uniquement) | **19** |
| Employés sans `business_id` | **0** |
| Employés avec divergence `business_id` vs `businessId` | **0** |
| Employés désactivés / archivés / supprimés | **0** |

### 2.3 Firebase Auth & Custom Claims JWT

| Métrique agrégée | Valeur |
|---|---|
| Nombre total de comptes Firebase Auth | **15** (correspondance 1:1 avec `users/{uid}`) |
| Comptes avec `emailVerified = true` | **10** |
| Comptes avec `emailVerified = false` | **5** (dont **4** utilisateurs tenant actifs) |
| Comptes désactivés (`disabled = true`) | **0** |
| Comptes portant des custom claims JWT (`employeeId`, `role`, `business_id`, `super_admin`) | **0** |

> **Constat clé sur les identités :** la Production repose à 100 % sur `users/{uid}` (0 custom claim JWT). Les **10/10** utilisateurs tenant actifs possèdent un `users/{uid}.employeeId` cohérent et un lien `firebase_uid` valide sur `employees/{empId}` — ils ne seront donc **pas** bloqués par la résolution `getActorEmployeeId()` ni par la règle `email_verified` sur le fallback email. Les **4** stubs vides et les **4** comptes actifs à email non vérifié restent à assainir en hygiène d'identité (P2).

---

## 3. Résultats Firestore Emulator — 12 scénarios obligatoires (Phase 4)

Exécution sur Firestore Emulator réel (`OpenJDK 21.0.13.1`, `127.0.0.1:8088`, `firestore.rules` `132 845` octets) :

- **Suite existante — `src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts` :** **2/2 PASS** (`0 skipped`).
- **Nouvelle suite ajoutée (non commitée) — `src/tests/unit/security/Gate14BFirestoreRulesRbacMatrix.test.ts` :** **6/7 PASS, 1 FAIL** (détection du dépassement des 1000 expressions sur `ledger_transactions` L1535).

| # | Scénario obligatoire | Source test | Rôle | Règle testée | Attendu | Observé | Résultat |
|---|---|---|---|---|---|---|---|
| 1 | Lecture propre présence (`get` + `list`) | Existant + Nouveau | `EMPLOYEE` | `attendance_records` (L1797) | Autorisé | Autorisé | **PASS** |
| 2 | Lecture présence collègue | Existant + Nouveau | `EMPLOYEE` | `attendance_records` (L1797) | Refusé | Refusé | **PASS** |
| 3 | Lecture propre badge | Existant + Nouveau | `EMPLOYEE` | `employee_badges` (L1760) | Autorisé | Autorisé | **PASS** |
| 4 | Lecture badge collègue | Existant + Nouveau | `EMPLOYEE` | `employee_badges` (L1760) | Refusé | Refusé | **PASS** |
| 5 | Lecture inter-tenant | Existant + Nouveau | `EMPLOYEE` | `attendance_records`, `ledger_transactions` | Refusé | Refusé | **PASS** |
| 6 | Écritures directes non autorisées | Existant + Nouveau | `EMPLOYEE` | `attendance_*`, `employee_badges`, `expense_claims`, `ledger_transactions` | Refusé | Refusé (`PERMISSION_DENIED`) | **PASS** |
| 7 | Employé sans `employeeId` ni custom claim | Nouveau (Gate 14B) | `EMPLOYEE` | `attendance_records`, `employee_badges` | Refusé | Refusé | **PASS** |
| 8 | Email non vérifié (`email_verified: false`) | Existant + Nouveau | `EMPLOYEE` | `isSelfEmployeeRecord` (L320/L333) | Refusé | Refusé | **PASS** |
| 9 | `ACCOUNTANT` conforme au périmètre financier (n'hérite pas `MANAGER`/`OWNER`) | Nouveau (Gate 14B) | `ACCOUNTANT` | `ledger_transactions`, `expense_claims`, `payroll_cycles`, `employees`, `workspace_settings_history` | Lectures autorisées / Écritures admin & GL refusées | Conforme | **PASS** |
| 10 | `AUDITOR` en lecture seule | Nouveau (Gate 14B) | `AUDITOR` | `ledger_transactions` (L1535) | Lecture autorisée / Écritures refusées | **ERREUR : limite 1000 expressions dépassée sur `get @ L1535`** | **FAIL (BLOQUANT)** |
| 11 | `MASTER_HEAD_TELLER` aucune approbation transfert interne | Nouveau (Gate 14B) | `MASTER_HEAD_TELLER` | `internal_transfers` (L1403) | Lecture autorisée / `create, update, delete` refusés | Conforme (`PERMISSION_DENIED`) | **PASS** |
| 12 | `SUPER_ADMIN` distinct de `OWNER` | Nouveau (Gate 14B) | `OWNER` / `SUPER_ADMIN` | `businesses/{id}/settings/features`, cross-tenant | `OWNER` refusé / `SUPER_ADMIN` autorisé | Conforme | **PASS** |

---

## 4. Matrice des risques (P0 / P1 / P2) et plan de remédiation (Phase 5)

| ID | Gravité | Fonctionnalité / Règle | Constat factuel | Remédiation requise |
|---|---|---|---|---|
| **G14B-01** | **P1 (BLOQUANT DÉPLOIEMENT)** | `ledger_transactions` (`firestore.rules:1534-1554`) | Dépassement de la limite Firestore de **1 000 expressions** pour `AUDITOR`, les rôles caisse (`JUNIOR/SENIOR/HEAD/MASTER_HEAD_TELLER`) et `EMPLOYEE` à cause de 4 appels redondants à `getBusinessId()`, `isTenantScoped()`, `isSuperAdmin()`, `isDocBusinessOwner()`. | Extraire un helper unique `canReadLedgerTransaction(data)` calculant `let bizId = getBusinessId(data);` et `let role = getActorRoleLower();` **une seule fois**, puis évaluer `role in ['owner','admin','manager','owner_admin','accountant','hr_payroll','auditor','head_teller','master_head_teller','senior_teller','junior_teller','teller'] || isSelfEmployeeRecord(data)`. Re-certifier les 12 scénarios sur Emulator avant tout déploiement. |
| **G14B-02** | **P2** | Hygiène Auth Production | 4 comptes tenant actifs ont `emailVerified = false` dans Firebase Auth (sans blocage immédiat car `employeeId` et `firebase_uid` sont valides, mais à régulariser pour cohérence avec la politique email vérifié). | Inviter ces utilisateurs à confirmer leur email lors de leur prochaine connexion (aucune migration destructive requise). |
| **G14B-03** | **P2** | Hygiène `users/{uid}` Production | 4 documents stubs vides (créés le 12/12/2026) sans `role`, `business_id` ni `employeeId`. | Aucun risque d'accès (refusés par les règles) ; nettoyage administratif optionnel hors périmètre critique. |
| **G14B-04** | **P2** | Optimisation préventive `firestore.rules` | D'autres règles combinant `isTenantScoped(getBusinessId(resource.data))` et `isTenantPayrollOrHrReader(getBusinessId(resource.data))` (`payroll_records`, `payrolls`, `payslips`, `employee_contracts`) répètent également `getBusinessId()` ; à garder sous surveillance en tests Emulator. | Factoriser `let b = getBusinessId(resource.data)` dans un helper dédié si un rôle `EMPLOYEE` s'approche de la limite d'expressions. |

- **Risques P0 (exposition inter-tenant, escalade de privilèges, fuite de données sensibles) :** **0 détecté**.

---

## 5. Plan de déploiement et de rollback (PRÉPARÉ — NON EXÉCUTÉ)

### Prérequis obligatoire avant déploiement (Gate 14C)
1. Corriger **G14B-01** dans `firestore.rules` (helper `canReadLedgerTransaction(data)` en passe unique).
2. Exécuter `Gate12FirestoreRulesEmulator.test.ts` + `Gate14BFirestoreRulesRbacMatrix.test.ts` sur Firestore Emulator et exiger **9/9 tests PASS (12/12 scénarios PASS)**.
3. Commiter et pousser la correction `firestore.rules` + le test `Gate14BFirestoreRulesRbacMatrix.test.ts`.

### Procédure de déploiement contrôlé (après Gate 14C PASS)
1. Sauvegarder les règles actuellement actives en Production avant écrasement (`firebase_get_security_rules` ou export du commit `f76d3df` de référence).
2. Déployer exclusivement les règles sur la base nommée Production :
   ```powershell
   npx firebase-tools deploy --only firestore:rules --project finopsht
   ```
3. Vérifier immédiatement en smoke test non destructif que `OWNER`, `AUDITOR`, `EMPLOYEE` et `ACCOUNTANT` conservent leurs lectures légitimes sans erreur `PERMISSION_DENIED`.

### Procédure de rollback immédiat (< 1 minute)
En cas de régression d'accès Production après déploiement :
1. Restaurer `firestore.rules` depuis le commit précédent validé (`git show f76d3df:firestore.rules > firestore.rules` dans un workspace isolé, sans modifier `main` par force-push) ou via l'onglet **Firestore → Rules → Release history** de la console Firebase (`finopsht`) en réactivant la release immédiatement antérieure.
2. Vérifier le rétablissement immédiat des lectures applicatives.

---

## 6. Verdict final

**`FAILED`** — **Déploiement des Firestore Rules BLOQUÉ jusqu'à correction de G14B-01** (dépassement de la limite de 1 000 expressions sur `ledger_transactions` L1535 démontré en Emulator réel sur le scénario 10 `AUDITOR`).

Aucune règle Firestore, aucun index, aucun document Production, aucun commit et aucun déploiement Vercel n'ont été modifiés pendant cette Gate.
