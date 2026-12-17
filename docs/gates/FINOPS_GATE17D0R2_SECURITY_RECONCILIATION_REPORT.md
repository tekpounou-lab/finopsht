# FINOPS ERP — GATE 17D.0-R2 : POST-REMEDIATION SECURITY & CHANGESET RECONCILIATION REPORT

**Date :** 16 décembre 2026  
**Mode :** STRICT READ-ONLY — NO MODIFICATION — NO RELEASE  
**Périmètre :** Vérification indépendante du changeset local consolidé (Gate 17B + Gate 17D.0-R) avant toute autorisation de **Gate 17D.1**.

---

## 1. Verdict final

**VERDICT : `PASS`**

- Identité Git & exactitude du changeset consolidé (**21 fichiers** = 18 modifiés + 3 créés) : **PASS**
- Correspondance 1-à-1 de la matrice RBAC (`firestore.rules` vs `PermissionService.ts`) sur les 14 rôles + 4 cas limites fail-closed : **PASS (0 divergence)**
- Audit `OptimizedResolver.ts`, `IdentityContext.tsx` et `PerformanceRepository.ts` : **PASS**
- Intégrité des fichiers protégés (Gates 12, 13B, 14D, 15A, 15D, 16A, `firestore.indexes.json`, `firebase.json`) : **PASS**
- Preuves de tests distinguées honnêtement (73/73 exécutés en Gate 17D.0-R ; 14/14 Emulator exécutés antérieurement en Gate 17B sur `firestore.rules` inchangé) : **PASS**

---

## 2. Identité Git et recalcul exact du changeset (Section 1)

| Paramètre | Valeur recalculée depuis Git |
|---|---|
| Repository | `C:/Users/yjanvier/Documents/finopsht/finopsht` |
| Branche active | `main` |
| `HEAD` local | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` |
| `origin/main` | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` |
| Fichiers staged (`git diff --cached --name-only`) | `0` |
| Fichiers suivis modifiés (`git diff --name-status`) | **18** (`16` Gate 17B/17C + `2` nouveaux modifiés Gate 17D.0-R : `IdentityContext.tsx`, `OptimizedResolver.ts`) |
| Fichiers non suivis dans `src/` | **3** (`Gate17BDashboardAndPerformanceRemediation.test.ts`, `Gate17BFirestoreRulesEmulator.test.ts`, `Gate17D0RCompatibilityRemediation.test.ts`) |
| **Total changeset consolidé** | **21 fichiers** (0 fichier étranger, 0 fichier manquant) |
| `git diff --check` | **PASS** (code sortie `0`) |

---

## 3. Comparaison exhaustive de la matrice RBAC (Section 2)

Comparaison directe entre `firestore.rules:308-325` (`isTenantAnalyticsReader(bizId)`) et `src/services/PermissionService.ts:221-242` (`TENANT_ANALYTICS_READER_ROLES` / `isTenantAnalyticsReaderRole(role)`):

| Rôle / Cas | `firestore.rules` (`isTenantAnalyticsReader`) | `PermissionService.ts` (`isTenantAnalyticsReaderRole`) | Concordance |
|---|---|---|---|
| `OWNER` | `true` (si tenant match ou `isDocBusinessOwner`) | `true` | **EXACT** |
| `ADMIN` | `true` (si tenant match) | `true` | **EXACT** |
| `MANAGER` | `true` (si tenant match) | `true` | **EXACT** |
| `OWNER_ADMIN` | `true` (si tenant match) | `true` | **EXACT** |
| `ACCOUNTANT` | `true` (si tenant match) | `true` | **EXACT** |
| `AUDITOR` | `true` (si tenant match — lecture seule) | `true` | **EXACT** |
| `DIRECTOR` | `true` (si tenant match) | `true` | **EXACT** |
| `HR_MANAGER` | `true` (si tenant match) | `true` | **EXACT** |
| `HR_PAYROLL` | `true` (si tenant match) | `true` | **EXACT** |
| `SUPER_ADMIN` | `true` (via `isSuperAdmin()` — périmètre plateforme distinct du tenant) | `true` | **EXACT** |
| `EMPLOYEE` | `false` | `false` | **EXACT** |
| `JUNIOR_TELLER` | `false` | `false` | **EXACT** |
| `SENIOR_TELLER` | `false` | `false` | **EXACT** |
| `HEAD_TELLER` | `false` | `false` | **EXACT** |
| `MASTER_HEAD_TELLER` | `false` | `false` | **EXACT** |
| `null` / `undefined` / `""` / `"UNKNOWN_ROLE"` | `false` (fail-closed) | `false` (fail-closed) | **EXACT** |

**Résultat :** 0 faux positif, 0 faux négatif, logique strictement fail-closed, séparation `SUPER_ADMIN` / rôles tenant préservée.

---

## 4. Audit `OptimizedResolver.ts` (Section 3)

- **Références `business_snapshots` recensées dans tout le fichier :** uniquement lignes `333` (`tryReadFromIndexedDbCache`) et `410` (`executeFirestoreFetch`).
- **Garde de rôle :** dans les deux chemins (cache IndexedDB et réseau Firestore/SWR), `const canReadBusinessSnapshot = isTenantAnalyticsReaderRole(role);` court-circuite la référence à `null` (`Promise.resolve(null)`) pour les rôles non autorisés — **aucun accès direct ni indirect via IndexedDB**.
- **Résilience :** la lecture optionnelle autorisée est protégée par `.catch(() => null)` (ligne 418), empêchant tout rejet de `Promise.all` de bloquer l'hydratation.
- **Lectures conservées pour `EMPLOYEE` & `TELLERS` :** `businesses/{businessId}`, `business_settings/{businessId}`, `subscriptions/{businessId}` et `businesses/{businessId}/settings/features` restent intégralement résolues et strictement scopées sur `businessId`.

---

## 5. Audit `IdentityContext.tsx` (Section 4)

- **Références `business_snapshots` recensées :** uniquement le listener temps réel lignes `506-528`, strictement conditionné par `const canSubscribeBusinessSnapshot = isTenantAnalyticsReaderRole(identity?.role);` (sinon `unsubSnap = () => {}`).
- **Nettoyage du listener :** `return () => { unsubSnap(); unsubDoc(); };` avec dépendances `[user?.uid, identity?.business?.id, identity?.role, stage]` (ligne 561) — garantit le démontage immédiat sur **logout**, **changement de tenant** et **changement de rôle**.
- **Protection callback obsolète :** `if (!auth.currentUser || auth.currentUser.uid !== user.uid) return;` (ligne 511) empêche toute mise à jour d'état après déconnexion ou changement d'utilisateur, sans boucle de reconnexion.

---

## 6. Audit `PerformanceRepository.ts` (Section 5)

- **Chemin canonique exclusif :** ligne 35 `const invoicesQuery = collection(db, "businesses", businessId, "invoices");` — aucune requête globale sur la collection racine `invoices`.
- **Isolation tenant :** `businessId` est obligatoire (validé avant appel dans `usePerformanceData.ts:251`) et la sous-collection est physiquement scopée sous `businesses/{businessId}/invoices`.
- **Absence de double comptage :** `usePerformanceData.ts:297` fusionne via `mergeById(fetchedData.invoices || [], ctxInvoices)` (déduplication stricte par `id`).
- **Filtres conservés :** les filtres de période, branche, département, devise et bases `CASH`/`ACCRUAL` restent appliqués par `selectSimplifiedMetrics` et `selectExpertMetrics`.

---

## 7. Distinction honnête des tests et preuves (Section 6)

| Catégorie | Preuves vérifiées | Statut d'exécution |
|---|---|---|
| **Exécutés pendant Gate 17D.0-R** | 9 suites unitaires & régression (**73/73 PASS**) : `Gate17D0R` (4/4), `Gate17B` (9/9), `PerformanceIntelligenceCenter` (7/7), `PerformanceIntelligenceDataIntegrity` (11/11), `FinancialReconciliation` (4/4), `Gate15D` (12/12), `Gate15A` (11/11), `Gate13B` (10/10), `P025` (5/5) + `npx tsc --noEmit` (**PASS**) + `npm run build` (**PASS**) + `git diff --check` (**PASS**). | **Exécutés et validés sur le changeset final (21 fichiers)** |
| **Exécutés antérieurement en Gate 17B (NON rejoués en Gate 17D.0-R)** | 3 suites Firestore Emulator OpenJDK 21 (**14/14 PASS**) : `Gate17BFirestoreRulesEmulator` (3/3), `Gate12FirestoreRulesEmulator` (2/2), `Gate14BFirestoreRulesRbacMatrix` (9/9). | **Certifiés sur la version exacte actuelle de `firestore.rules` (non modifiée depuis Gate 17B)** |
| **Non exécutés** | Smoke tests authentifiés en Production sur `https://finopsht.vercel.app`. | **Non exécutés (en attente de release Gate 17D.1)** |

---

## 8. Intégrité des fichiers protégés (Section 7)

Confirmé par `git diff --name-only` : **0 modification** sur `firestore.indexes.json`, `firebase.json`, `src/services/badges/*`, `src/pages/employee/*`, `src/lib/generateBadgePdf.ts`, `src/repositories/LedgerRepository.ts`, `public/*`, `vite.config.ts`, `index.html`.  
`firestore.rules` est strictement identique à la version certifiée en Gate 17B/17C (aucune modification durant Gate 17D.0-R).

---

## 9. Risques résiduels avant Gate 17D.1

1. **Séquencement obligatoire de release :** déployer le code applicatif sur Vercel Production (`Ready`) **avant** de déployer `firestore.rules`, afin qu'aucune session `EMPLOYEE` / `TELLER` n'exécute l'ancien bundle contre les nouvelles règles.
2. **Avertissements LF/CRLF locaux :** `src/hooks/useCashBasisBI.ts` et `src/domains/cash/hooks/useCashBasisBI.ts` (sans impact fonctionnel, `git diff --check` PASS).
3. **Validation Production authentifiée :** à exécuter en session supervisée après Gate 17D.1 selon la matrice Gate 17D.0.

---

**Arrêt obligatoire respecté :** aucun fichier modifié, aucun commit, aucun push, aucun déploiement Vercel/Firebase, Gate 17D.1 non démarrée. En attente de votre autorisation explicite pour **Gate 17D.1**.
