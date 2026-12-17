# FINOPS ERP — GATE 17D.2C : PRODUCTION AUTHENTICATED COMPATIBILITY & SECURITY REPORT

**Date :** 2026-12-16  
**Mode :** CONTROLLED PRODUCTION AUDIT — STRICT READ-ONLY  
**Verdict final :** **`BLOCKED — AWAITING EXPLICIT AUTHORIZATION`** *(Phase 0 Preflight **PASS** ; Phase 1 Inventaire & Matrice RBAC **PASS** ; Phases 3–4 Tests authentifiés Production **NON DÉMARRÉES** conformément au stop-gate obligatoire de Phase 2)*

---

## 1. Identité Git et SHA

| Contrôle | Valeur attendue | Valeur observée | Statut |
|---|---|---|---|
| Dépôt | `C:/Users/yjanvier/Documents/finopsht/finopsht` | `C:/Users/yjanvier/Documents/finopsht/finopsht` | PASS |
| Branche active | `main` | `main` | PASS |
| `HEAD` local | `51ea3fef1a83e678db025d73fcb60ebd5868151c` | `51ea3fef1a83e678db025d73fcb60ebd5868151c` | PASS |
| `origin/main` | `51ea3fef1a83e678db025d73fcb60ebd5868151c` | `51ea3fef1a83e678db025d73fcb60ebd5868151c` | PASS |
| Parent `HEAD~1` | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` | PASS |
| Working tree (suivis) | Propre | Propre (vide) | PASS |
| Index Git (staged) | Vide | Vide | PASS |

---

## 2. Identité du déploiement Vercel

| Propriété | Valeur observée (`npx vercel inspect dpl_Fc8umA8kuCxTvnVZKVaD8qrhAYk4`) | Statut |
|---|---|---|
| Deployment ID | `dpl_Fc8umA8kuCxTvnVZKVaD8qrhAYk4` | PASS |
| Nom / Projet | `finopsht` (`tekpounou-labs-projects`) | PASS |
| Target | `production` | PASS |
| Statut | `● Ready` (créé le `2026-12-16 12:59:23 GMT-0500`, build `1m 7s`) | PASS |
| URL canonique | `https://finopsht-fitubn5f3-tekpounou-labs-projects.vercel.app` | PASS |
| Domaine Production | `https://finopsht.vercel.app` | PASS |
| Commit déployé | `51ea3fe` (branche `main`, confirmé au Gate 17D.2B) | PASS |
| Santé `/api/health` | HTTP `200` — `{"status":"ok","timestamp":"2026-12-16T18:25:57.951Z","offlineReady":true,"service":"FinOps Enterprise ERP Engine"}` | PASS |

---

## 3. Version effective des règles Firestore en Production

Vérification directe en lecture seule des règles Firestore publiées sur le projet `finopsht` (`ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`) :

| Référence | Longueur (car.) | SHA-256 (16 hex) | Contient `isTenantAnalyticsReader` | Correspondance Production |
|---|---|---|---|---|
| **Production active (live)** | `130 345` | `910cf7ed92d1e5a5` | `false` | **LIVE** |
| `93807a4:firestore.rules` (Gate 14D — antérieure à 17D.2B) | `130 345` | `910cf7ed92d1e5a5` | `false` | **EXACT MATCH (`true`)** |
| `51ea3fe:firestore.rules` (Gate 17B/17D.2B — non déployée) | `131 812` | `f072a77f492979ae` | `true` | `false` (non publiée) |

**Constat Phase 0.8 :** **PASS** — la Production exécute toujours la version des règles Firestore antérieure à Gate 17D.2B (`910cf7ed92d1e5a5`), tandis que le frontend/backend Production sert le commit `51ea3fe` contenant les gardes clients `Gate 17D.0-R`.

---

## 4. Inventaire anonymisé des comptes de test (Phase 1)

Conformément aux règles strictes (aucun secret, aucun accès aux données personnelles réelles non nécessaires, aucune création de compte en Production) :

- **Comptes de test automatisés dédiés configurés localement :** **0** (aucun identifiant ni jeton de test stocké localement).
- **Comptes existants connus en Production (inventaire agrégé anonymisé issu des audits précédents Gates 14B/15C) :**
  - `OWNER` : `2` comptes existants — **non autorisés à ce stade / aucune session supervisée active**.
  - `MANAGER` : `1` compte existant — **non autorisé à ce stade / aucune session supervisée active**.
  - `EMPLOYEE` : `5` comptes existants — **non autorisés à ce stade / aucune session supervisée active**.
  - `SUPER_ADMIN` : `1` compte existant — **non autorisé à ce stade / aucune session supervisée active**.
  - `ACCOUNTANT` : `0` compte existant en Production.
  - `AUDITOR` : `0` compte existant en Production.
  - Autres rôles (`ADMIN`, `OWNER_ADMIN`, `DIRECTOR`, `HR_MANAGER`, `HR_PAYROLL`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`) : `0` compte de test déclaré dans les inventaires précédents.

**Séparation `SUPER_ADMIN` / `OWNER` / `OWNER_ADMIN` (vérification statique & parité Gate 17D.0-R3) :**
- `SUPER_ADMIN` : autorisé uniquement via `isSuperAdmin()` ; contexte plateforme distinct des rôles tenant.
- `OWNER` et `OWNER_ADMIN` : tous deux présents dans les `10/10` rôles `TENANT_ANALYTICS_READER_ROLES` (`PermissionService.ts`) et `isTenantAnalyticsReader(bizId)` (`firestore.rules` Gate 17B), strictement bornés au tenant (`isBusinessMember(bizId)` / `business_id`), sans privilège inter-tenant.

---

## 5. Matrice des rôles testés et non testés

| Rôle | Accès attendu à `business_snapshots` | Compte Production connu (anonymisé) | Statut Gate 17D.2C | Motif |
|---|---|---|---|---|
| `OWNER` | Autorisé (tenant-scoped) | 2 comptes existants | **NOT TESTED (BLOCKED)** | En attente d'autorisation explicite & session supervisée |
| `ADMIN` | Autorisé (tenant-scoped) | Aucun compte de test déclaré | **NOT TESTED** | Aucun compte de test autorisé disponible |
| `MANAGER` | Autorisé (tenant-scoped) | 1 compte existant | **NOT TESTED (BLOCKED)** | En attente d'autorisation explicite & session supervisée |
| `OWNER_ADMIN` | Autorisé (tenant-scoped) | Aucun compte de test déclaré | **NOT TESTED** | Aucun compte de test autorisé disponible |
| `ACCOUNTANT` | Autorisé (tenant-scoped) | 0 compte en Production | **NOT TESTED** | Compte absent en Production (création interdite) |
| `AUDITOR` | Autorisé (tenant-scoped) | 0 compte en Production | **NOT TESTED** | Compte absent en Production (création interdite) |
| `DIRECTOR` | Autorisé (tenant-scoped) | Aucun compte de test déclaré | **NOT TESTED** | Aucun compte de test autorisé disponible |
| `HR_MANAGER` | Autorisé (tenant-scoped) | Aucun compte de test déclaré | **NOT TESTED** | Aucun compte de test autorisé disponible |
| `HR_PAYROLL` | Autorisé (tenant-scoped) | Aucun compte de test déclaré | **NOT TESTED** | Aucun compte de test autorisé disponible |
| `SUPER_ADMIN` | Selon contexte tenant et règles canoniques | 1 compte existant | **NOT TESTED (BLOCKED)** | En attente d'autorisation explicite & session supervisée |
| `EMPLOYEE` | **Refusé** (aucune lecture/subscription client) | 5 comptes existants | **NOT TESTED (BLOCKED)** | En attente d'autorisation explicite & session supervisée |
| `JUNIOR_TELLER` | **Refusé** | Aucun compte de test déclaré | **NOT TESTED** | Aucun compte de test autorisé disponible |
| `SENIOR_TELLER` | **Refusé** | Aucun compte de test déclaré | **NOT TESTED** | Aucun compte de test autorisé disponible |
| `HEAD_TELLER` | **Refusé** | Aucun compte de test déclaré | **NOT TESTED** | Aucun compte de test autorisé disponible |
| `MASTER_HEAD_TELLER` | **Refusé** | Aucun compte de test déclaré | **NOT TESTED** | Aucun compte de test autorisé disponible |
| `Rôle inconnu / absent` | **Refusé** | Non applicable (création interdite) | **NOT TESTED** | Couvert uniquement en Firestore Emulator (`Gate17BFirestoreRulesEmulator.test.ts`) |

---

## 6. Protocole proposé pour Phase 2 — Demande d'autorisation explicite avant Phases 3–4

Aucune connexion authentifiée ni requête authentifiée n'a été lancée. Avant d'exécuter les Phases 3 et 4, les opérations de **lecture seule strictes** suivantes sont soumises à autorisation explicite :

1. **Comptes et rôles ciblés (via sessions navigateur supervisées ouvertes manuellement par le propriétaire, sans jamais communiquer de mot de passe ou jeton) :**
   - Priorité 1 (critique `INCOMP-17D0-01`) : **1 compte `EMPLOYEE`** existant autorisé.
   - Priorité 2 : **1 compte `OWNER`** existant autorisé.
   - Priorité 3 : **1 compte `MANAGER`** existant autorisé.
   - Priorité 4 : **1 compte `SUPER_ADMIN`** existant autorisé.
2. **Opérations de lecture exactes prévues (ZERO écriture) :**
   - Connexion supervisée sur `https://finopsht.vercel.app` avec DevTools Network + Console actifs.
   - Inspection de l'hydratation (`IdentityContext`, `OptimizedResolver`, `businessId`, `role`, `operational_profile`).
   - Vérification sur les requêtes réseau Firestore/WebChannel que :
     - pour `EMPLOYEE` : **aucune** lecture `getDoc` ni abonnement temps réel `business_snapshots/{businessId}` n'est émis, aucune erreur `PERMISSION_DENIED`, et `Employee Workspace` + `Ma Présence` + `Ma Paie` restent fonctionnels ;
     - pour `OWNER` / `MANAGER` : chargement en lecture seule de `/dashboard`, `/dashboard?tab=performance` (PIC), Business Intelligence, Payroll, Invoices (`businesses/{businessId}/invoices`), sans données synthétiques (`* 1.15`), sans double comptage, sans fuite inter-branches/inter-tenants ;
     - pour `SUPER_ADMIN` : vérification en lecture seule de `/admin` et du contexte tenant.
3. **Limites explicites de chaque test :**
   - **Zéro écriture** : aucun check-in, aucun calcul persisté, aucune approbation, aucune création/modification/suppression de document.
   - **Couverture partielle intrinsèque** : les rôles sans compte existant en Production (`ACCOUNTANT`, `AUDITOR`, `ADMIN`, `OWNER_ADMIN`, `DIRECTOR`, `HR_MANAGER`, `HR_PAYROLL`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`) ne pourront pas être testés en Production sans création de compte (interdite) et resteront couverts par la suite Firestore Emulator (`14/14 PASS`) et les tests unitaires (`Gate17D0RCompatibilityRemediation.test.ts`).
   - **Isolation inter-tenant active** : vérifiable en lecture seule uniquement si deux tenants distincts autorisés sont mis à disposition ; sinon vérifiée via les filtres `business_id` observés côté client + suite Emulator multi-tenant.

---

## 7. Résultats détaillés par compte et par module

- **Phases 3 et 4 :** non exécutées (stop-gate Phase 2 respecté). Aucune donnée utilisateur réelle consultée.

---

## 8. Vérifications d'isolation tenant

- **Production authentifiée :** `NOT EXECUTED` (en attente d'autorisation Phase 2).
- **Preuves préalables disponibles (non substitutives à Production) :** parité RBAC 10/10 rôles (`Gate 17D.0-R3`) et tests Firestore Emulator multi-tenant (`Gate 17D.1`, `14/14 PASS`).

---

## 9. Erreurs observées et classification

- **Erreurs Phase 0 :** `0`
- **Anomalies P0 / P1 / P2 / P3 détectées pendant Gate 17D.2C :** aucune constatée à ce stade (Phases 3–4 non encore exécutées).

---

## 10. Preuves techniques expurgées de tout secret

- Git : `BRANCH=main`, `HEAD=51ea3fef1a83e678db025d73fcb60ebd5868151c`, `ORIGIN_MAIN=51ea3fef1a83e678db025d73fcb60ebd5868151c`, `PARENT=93807a4a980c2eabdbf2a97f892d3abc23c5e0d0`, `TRACKED_STATUS=` (vide), `STAGED=` (vide).
- Vercel : `dpl_Fc8umA8kuCxTvnVZKVaD8qrhAYk4`, `target=production`, `status=● Ready`, alias `https://finopsht.vercel.app`.
- HTTP : `GET https://finopsht.vercel.app/api/health` → `200 OK` (`2026-12-16T18:25:57.951Z`).
- Firestore Rules Live : `PROD_LEN=130345`, `SHA256_16=910cf7ed92d1e5a5`, `EXACT_MATCH_PREV=true` (`93807a4`), `PROD_HAS_isTenantAnalyticsReader=false`.

---

## 11. Limitations et tests impossibles à effectuer

1. **Blocage courant (Phase 2) :** aucune autorisation explicite de tests authentifiés ni session supervisée n'a encore été fournie.
2. **Absence de comptes Production pour 11 rôles :** `ACCOUNTANT`, `AUDITOR`, `ADMIN`, `OWNER_ADMIN`, `DIRECTOR`, `HR_MANAGER`, `HR_PAYROLL`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER` (création de comptes de test strictement interdite).
3. **Absence de modification autorisée :** aucune opération d'écriture ou de recalcul persisté ne sera déclenchée.

---

## 12. Verdict final et recommandation pour la Gate suivante

- **Verdict final :** **`BLOCKED — AWAITING EXPLICIT AUTHORIZATION`**
- **Statut de publication `firestore.rules` :** **NO-GO tant que les tests authentifiés Production (Phases 3–4) n'ont pas été autorisés et validés.**
- **Recommandation :**
  1. Confirmer explicitement l'autorisation d'exécuter les Phases 3–4 en lecture seule sur Production en précisant les comptes/rôles autorisés (`EMPLOYEE`, `OWNER`, `MANAGER`, `SUPER_ADMIN`) et le mode de session supervisée souhaité (connexion manuelle dans le navigateur contrôlé ou exécution guidée).
  2. Ne lancer aucun déploiement de `firestore.rules` (Gate 17D.3) avant la clôture de Gate 17D.2C sans anomalie P0/P1.
