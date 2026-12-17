# FINOPS ERP — GATE 14C : LEDGER RULES EXPRESSION-LIMIT REMEDIATION & FULL EMULATOR RECERTIFICATION REPORT

**Date :** 15 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**SHA Git (`HEAD == origin/main`) :** `b8b4201bc9a58fff23c652832607aa24add5118b`  
**Projet Firebase / Base :** `finopsht` (`231531725507`) / `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`  
**Verdict final :** **`GATE 14C PASS`**

---

## 1. Cause racine (G14B-01)

Dans `firestore.rules` (bloc `match /ledger_transactions/{txId}`, lignes 1534–1554 avant correction), les règles `allow get` et `allow list` enchaînaient 4 appels redondants à `getBusinessId(resource.data)` à l'intérieur de 4 helpers indépendants (`isTenantScoped`, `isTenantFinanceOrManager`, `isTenantAuditor`, `isTenantCashOperator`), suivis de `isSelfEmployeeRecord(resource.data)`.

Chaque helper ré-évaluait :
- `hasConsistentTenantFields(data)` + `rawBusinessId(data)` (4 fois) ;
- `isSuperAdmin()` (4 fois) ;
- `isDocBusinessOwner(b)` et `hasTokenOrProfileTenant(b)` (jusqu'à 4 fois) ;
- `hasProfileRoleIn(...)` (jusqu'à 3 fois).

Pour tout rôle ne court-circuitant pas sur `isTenantFinanceOrManager` (`AUDITOR`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `EMPLOYEE`), l'évaluateur CEL Firestore atteignait la **limite dure de 1 000 expressions** (`Unable to evaluate the expression as the maximum of 1000 expressions to evaluate has been reached`).

---

## 2. Remédiation appliquée & fonctions optimisées

Introduction d'un helper en passe unique `canReadLedgerTransaction(data)` dans `firestore.rules` (lignes 1534–1568) :

- **Résolution tenant unique :** `let b = getBusinessId(d);` — préserve intégralement `hasConsistentTenantFields(d)` et `rawBusinessId(d)` (aucune suppression de contrôle).
- **Résolution rôle unique :** `let role = getActorRoleLower();` — lit le rôle JWT ou le profil `users/{uid}` une seule fois.
- **Vérification tenant unique :** `!(b in ['none', '', null])` + `hasTokenOrProfileTenant(b)` (ou `isDocBusinessOwner(b)` pour le propriétaire déclaré sur `businesses/{b}`).
- **Union exacte des rôles autorisés :** `['owner', 'admin', 'manager', 'owner_admin', 'accountant', 'hr_payroll', 'auditor', 'head_teller', 'master_head_teller', 'senior_teller', 'junior_teller', 'teller']` — strictement équivalente à l'union `isTenantFinanceOrManager ∪ isTenantAuditor ∪ isTenantCashOperator`.
- **Conservation de `isSelfEmployeeRecord(d)`** pour les lectures propres d'un `EMPLOYEE`.
- **Règles d'écriture strictement inchangées :** `allow create, update, delete: if false;`.

### Fichiers modifiés / créés (périmètre strict)

| Fichier | Type | Objet |
|---|---|---|
| `firestore.rules` | Modifié (`+29 / -15`) | Ajout de `canReadLedgerTransaction(data)` et simplification de `match /ledger_transactions/{txId}` |
| `src/tests/unit/security/Gate14BFirestoreRulesRbacMatrix.test.ts` | Créé / complété | 9 tests Emulator couvrant les 12 scénarios obligatoires + matrice complète `ledger_transactions` (tous rôles, `get`, `list`, `create`/`update`/`delete`) |
| `src/tests/unit/security/P025FirestoreFinancialRules.test.ts` | Modifié (`+13 / -5`) | Mise à jour de l'assertion statique sur `match /ledger_transactions` pour vérifier `canReadLedgerTransaction(resource.data)` et tous ses invariants internes |

---

## 3. Matrice des permissions `ledger_transactions` — Avant / Après

| Rôle / Contexte | Attendu (`get` / `list` même tenant) | Avant (Gate 14B Emulator) | Après (Gate 14C Emulator) | Cross-tenant (`get`/`list`) | `create`/`update`/`delete` |
|---|---|---|---|---|---|
| `SUPER_ADMIN` | Autorisé (tous tenants) | Autorisé | **PASS** (Autorisé) | Autorisé (plateforme) | Refusé (`false`) |
| `OWNER` | Autorisé | Autorisé | **PASS** (Autorisé) | **PASS** (Refusé) | **PASS** (Refusé) |
| `MANAGER` | Autorisé | Autorisé | **PASS** (Autorisé) | **PASS** (Refusé) | **PASS** (Refusé) |
| `ACCOUNTANT` | Autorisé | Autorisé | **PASS** (Autorisé) | **PASS** (Refusé) | **PASS** (Refusé) |
| `AUDITOR` | Autorisé (lecture seule) | **FAIL (1000 expr.)** | **PASS** (Autorisé) | **PASS** (Refusé) | **PASS** (Refusé) |
| `JUNIOR_TELLER` | Autorisé | Bloqué (>1000 expr.) | **PASS** (Autorisé) | **PASS** (Refusé) | **PASS** (Refusé) |
| `SENIOR_TELLER` | Autorisé | Bloqué (>1000 expr.) | **PASS** (Autorisé) | **PASS** (Refusé) | **PASS** (Refusé) |
| `HEAD_TELLER` | Autorisé | Bloqué (>1000 expr.) | **PASS** (Autorisé) | **PASS** (Refusé) | **PASS** (Refusé) |
| `MASTER_HEAD_TELLER` | Autorisé | Bloqué (>1000 expr.) | **PASS** (Autorisé) | **PASS** (Refusé) | **PASS** (Refusé) |
| `EMPLOYEE` (propre tx) | Autorisé (`get` + `list` filtré) | Bloqué (>1000 expr.) | **PASS** (Autorisé) | **PASS** (Refusé) | **PASS** (Refusé) |
| `EMPLOYEE` (collègue / société) | Refusé | Refusé | **PASS** (Refusé) | **PASS** (Refusé) | **PASS** (Refusé) |
| Autre tenant (`biz_b`) | Refusé | Refusé | **PASS** (Refusé) | **PASS** (Refusé) | **PASS** (Refusé) |
| Sans identité tenant valide | Refusé | Refusé | **PASS** (Refusé) | **PASS** (Refusé) | **PASS** (Refusé) |
| Rôle inconnu (`EXTERNAL_GUEST`) | Refusé | Refusé | **PASS** (Refusé) | **PASS** (Refusé) | **PASS** (Refusé) |

- **Audit du diff :** aucun élargissement de permissions, aucun affaiblissement de l'isolation tenant, aucun changement de politique `SUPER_ADMIN`, aucun changement sur `internal_transfers`, aucune modification de `firestore.indexes.json` ni des services métier.

---

## 4. Résultats de certification dynamique & technique (Phases 4 & 5)

| Validation | Résultat | Détails |
|---|---|---|
| `Gate12FirestoreRulesEmulator.test.ts` (Emulator réel) | **2/2 PASS** | `0 skipped`, `0 failed` (OpenJDK `21.0.13.1`, `127.0.0.1:8088`, `rulesBytes=133062`) |
| `Gate14BFirestoreRulesRbacMatrix.test.ts` (Emulator réel) | **9/9 PASS** | **12/12 scénarios obligatoires PASS** + tous les tests `ledger_transactions` (`get`, `list`, refus `create`/`update`/`delete`), **0 dépassement de 1 000 expressions** |
| `P025FirestoreFinancialRules.test.ts` | **5/5 PASS** | `P025_EXIT=0` |
| `npx tsc --noEmit` | **PASS** | `TSC_EXIT=0` (0 erreur TypeScript) |
| `npm run build` | **PASS** | `BUILD_EXIT=0` (Vite `49.05s`, `dist/server.cjs` `1.6mb`, `api/_server.cjs` `1.6mb`) |
| `git diff --check` | **PASS** | `DIFF_CHECK_EXIT=0` |

---

## 5. Risques résiduels & arrêt contrôlé

- **Règles Production non encore déployées :** conformément aux interdictions de Gate 14C, `firestore.rules` n'a **pas** été déployé, commité ni poussé. Une Gate dédiée (ex. Gate 14D) devra être autorisée pour le commit/push des 3 fichiers validés et le déploiement contrôlé `npx firebase-tools deploy --only firestore:rules --project finopsht`.
- **Hygiène P2 (rappel Gate 14B) :** 4 comptes tenant actifs en Production ont `emailVerified = false` (sans blocage fonctionnel car `users/{uid}.employeeId` et `firebase_uid` sont valides) et 4 stubs `users/{uid}` vides existent (refusés par les règles).

---

## 6. Verdict final

**`GATE 14C PASS`** — **G14B-01 résolu, 12/12 scénarios obligatoires + matrice complète `ledger_transactions` certifiés PASS sur Firestore Emulator réel sans dépassement d'expressions.**
