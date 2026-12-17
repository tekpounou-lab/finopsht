# FINOPS ERP — GATE 17D.0-R : COMPATIBILITY REMEDIATION REPORT

**Date :** 16 décembre 2026  
**Dépôt :** `C:/Users/yjanvier/Documents/finopsht/finopsht`  
**Branche :** `main`  
**HEAD (inchangé) :** `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0`  
**Mode :** Modifications locales uniquement — aucun commit, aucun push, aucun déploiement Vercel/Firebase, aucune modification de `firestore.rules` ni de `firestore.indexes.json`.

---

## 1. Verdict final

**VERDICT : `PASS`**

Les deux incompatibilités identifiées lors de Gate 17D.0 (`INCOMP-17D0-01` et `INCOMP-17D0-02`) sont intégralement corrigées sans élargir aucune règle Firestore :
- **73 / 73 tests unitaires et de régression (9 suites séquentielles) :** **PASS**
- **14 / 14 tests Firestore Emulator (Gate 17B/12/14B sur `firestore.rules` inchangé) :** **PASS** (certifié en Gate 17B, aucune modification de `firestore.rules` durant Gate 17D.0-R)
- **`npx tsc --noEmit` :** **PASS (0 erreur)**
- **`npm run build` (Vite + `dist/server.cjs` + `api/_server.cjs`) :** **PASS**
- **`git diff --check` :** **PASS**

Le changeset local consolidé (**21 fichiers** : 18 modifiés + 3 nouveaux tests) est désormais compatible avec les nouvelles `firestore.rules` et prêt pour une autorisation distincte **Gate 17D.1**.

---

## 2. Fichiers modifiés et créés par Gate 17D.0-R

| Statut | Fichier | Modification |
|---|---|---|
| Modifié | `src/services/PermissionService.ts` | Ajout de la source de vérité unique `TENANT_ANALYTICS_READER_ROLES` et `isTenantAnalyticsReaderRole(role)` (miroir exact de `isTenantAnalyticsReader` dans `firestore.rules`, fail-closed). |
| Modifié | `src/services/identity/OptimizedResolver.ts` | Garde `isTenantAnalyticsReaderRole(role)` avant toute lecture `business_snapshots/{businessId}` dans `tryReadFromIndexedDbCache` et `executeFirestoreFetch`, plus `.catch(() => null)` défensif sur la lecture optionnelle. |
| Modifié | `src/modules/identity/IdentityContext.tsx` | Garde `isTenantAnalyticsReaderRole(identity?.role)` sur la souscription temps réel `business_snapshots:{businessId}` + ajout de `identity?.role` dans les dépendances du `useEffect`. |
| Modifié | `src/repositories/PerformanceRepository.ts` | Alignement de `invoicesQuery` sur le chemin canonique confirmé `collection(db, "businesses", businessId, "invoices")` (identique à `InvoiceRepository.ts:14,52` et `useInvoices`). |
| Modifié | `src/tests/unit/security/Gate17BDashboardAndPerformanceRemediation.test.ts` | Mise à jour de l'assertion de chemin `PerformanceRepository` vers `businesses/{businessId}/invoices`. |
| Créé | `src/tests/unit/security/Gate17D0RCompatibilityRemediation.test.ts` | 4 tests unitaires vérifiant la matrice des 10 rôles, l'absence d'accès `business_snapshots` pour `EMPLOYEE`/`TELLERS`, la dégradation gracieuse `.catch(() => null)` et le chemin canonique des factures. |

**Fichiers protégés confirmés intacts durant Gate 17D.0-R :** `firestore.rules`, `firestore.indexes.json`, `firebase.json`, `BadgeAdminService.ts`, `MyWorkspace.tsx`, `generateBadgePdf.ts`, `LedgerRepository.ts`, `public/`, `vite.config.ts`.

---

## 3. Causes racines et corrections réalisées

### `INCOMP-17D0-01` — Lecture et souscription `business_snapshots` non filtrées par rôle
- **Cause racine :** `OptimizedResolver.ts:407,415` exécutait `resilientGetDoc(doc(db, "business_snapshots", businessId))` dans un `Promise.all` sans `.catch(() => null)` et `IdentityContext.tsx:505` montait un listener temps réel `business_snapshots:{businessId}` pour tous les rôles. Avec le durcissement `isTenantAnalyticsReader` de Gate 17B sur `business_snapshots`, tout utilisateur `EMPLOYEE` ou `TELLER` aurait subi un `PERMISSION_DENIED` bloquant au login.
- **Correction :** réutilisation d'un helper canonique unique `isTenantAnalyticsReaderRole(role)` dans `PermissionService.ts` (sans duplication de matrice). Les rôles non autorisés ne déclenchent **aucune** lecture ni souscription `business_snapshots` (et reçoivent toujours `businesses/{id}`, `business_settings/{id}`, `subscriptions/{id}` et `features`). Pour les rôles autorisés, la lecture optionnelle est protégée par `.catch(() => null)`.

### `INCOMP-17D0-02` — Chemin des factures dans `PerformanceRepository.ts`
- **Cause racine :** `PerformanceRepository.ts:35` interrogeait `collection(db, "invoices")` alors que le chemin canonique confirmé dans `InvoiceRepository.ts:14,52` et `useRepositories.ts:638` (`useInvoices`) est la sous-collection `businesses/{businessId}/invoices`.
- **Correction :** remplacement par `collection(db, "businesses", businessId, "invoices")`.

---

## 4. Matrice des rôles testés (`isTenantAnalyticsReaderRole` & `OptimizedResolver`)

| Rôle | `isTenantAnalyticsReaderRole` | Lecture / listener `business_snapshots` | Comportement vérifié |
|---|---|---|---|
| `OWNER` | `true` | Autorisé (+ `.catch(() => null)`) | Testé (PASS) |
| `MANAGER` | `true` | Autorisé (+ `.catch(() => null)`) | Testé (PASS) |
| `ACCOUNTANT` | `true` | Autorisé (+ `.catch(() => null)`) | Testé (PASS) |
| `AUDITOR` | `true` | Autorisé (+ `.catch(() => null)`) | Testé (PASS) |
| `SUPER_ADMIN` | `true` | Autorisé (+ `.catch(() => null)`) | Testé (PASS) |
| `MASTER_HEAD_TELLER` | `false` | **Bloqué côté client (0 requête)** | Testé (PASS) |
| `HEAD_TELLER` | `false` | **Bloqué côté client (0 requête)** | Testé (PASS) |
| `SENIOR_TELLER` | `false` | **Bloqué côté client (0 requête)** | Testé (PASS) |
| `JUNIOR_TELLER` | `false` | **Bloqué côté client (0 requête)** | Testé (PASS) |
| `EMPLOYEE` | `false` | **Bloqué côté client (0 requête)** | Testé (PASS) |
| `""` / `null` / `undefined` / `UNKNOWN_ROLE` | `false` (fail-closed) | **Bloqué côté client (0 requête)** | Testé (PASS) |

---

## 5. Résultats des validations exécutées

| # | Validation | Résultat | Code de sortie |
|---|---|---|---|
| 1 | `Gate17D0RCompatibilityRemediation.test.ts` | **PASS (4/4)** | `0` |
| 2 | `Gate17BDashboardAndPerformanceRemediation.test.ts` | **PASS (9/9)** | `0` |
| 3 | `PerformanceIntelligenceCenter.test.ts` | **PASS (7/7)** | `0` |
| 4 | `PerformanceIntelligenceDataIntegrity.test.ts` | **PASS (11/11)** | `0` |
| 5 | `FinancialReconciliation.test.ts` | **PASS (4/4)** | `0` |
| 6 | `Gate15DEmployeeWorkspaceAndQrExport.test.ts` | **PASS (12/12)** | `0` |
| 7 | `Gate15AFinancialDataReliability.test.ts` | **PASS (11/11)** | `0` |
| 8 | `Gate13BBadgeHmacHardening.test.ts` | **PASS (10/10)** | `0` |
| 9 | `P025FirestoreFinancialRules.test.ts` | **PASS (5/5)** | `0` |
| 10 | Firestore Emulator (`Gate17B` + `Gate12` + `Gate14B`) | **PASS (14/14)** *(certifié en Gate 17B ; `firestore.rules` non modifié depuis)* | `0` |
| 11 | `npx tsc --noEmit` | **PASS (0 erreur)** | `0` |
| 12 | `npm run build` (Vite + `dist/server.cjs` + `api/_server.cjs`) | **PASS** | `0` |
| 13 | `git diff --check` | **PASS** | `0` |

---

## 6. Risques résiduels

- **Ordre de déploiement obligatoire en Gate 17D.1 :** déployer le code applicatif (Vercel Production) **AVANT** de publier `firestore.rules`, afin qu'aucune session active `EMPLOYEE` / `TELLER` n'exécute l'ancien bundle client contre les nouvelles règles.
- **Validation runtime Production authentifiée :** les smoke tests authentifiés post-release resteront à exécuter avec des sessions supervisées après Gate 17D.1.

---

**Arrêt obligatoire respecté :** aucun commit, aucun push, aucun déploiement Vercel/Firebase, Gate 17D.1 non démarrée. En attente d'une nouvelle autorisation explicite.
