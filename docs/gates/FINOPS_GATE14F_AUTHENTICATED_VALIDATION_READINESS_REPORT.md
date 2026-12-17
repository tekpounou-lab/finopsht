# FINOPS ERP — GATE 14F : AUTHENTICATED VALIDATION PREPARATION & OPERATIONAL READINESS REPORT

**Date :** 15 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**SHA Git (`HEAD == origin/main`) :** `f676ed784d982d09c4d54e43e69881f0edaaaeef`  
**Application Production :** `https://finopsht.vercel.app`  
**Projet Firebase / Base :** `finopsht` (`231531725507`) / `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`  
**Verdict final :** **`GATE 14F PASS`** *(protocole de smoke tests supervisés immédiatement exécutable, parcours `ledger_transactions` cartographiés, 0 anomalie critique P0/P1)*

---

## 1. Baseline Production (Phase 1)

Aucun code n'a été modifié depuis Gate 14E (`HEAD == origin/main == f676ed784d982d09c4d54e43e69881f0edaaaeef`, `git diff --name-status` vide, `git diff --check` exit `0`). Les preuves Production certifiées en Gate 14E restent intégralement valides :

- **Vercel Production :** `dpl_BBakDUdYNaPEAvwytvGTrnLPPrBs`, état **`READY`**, SPA `/` HTTP **`200`**, `/api/health` HTTP **`200`**.
- **Règles Firestore publiées :** correspondance exacte bit-à-bit (**SHA-256 `910cf7ed92d1e5a5`**) avec `firestore.rules` sur `f676ed7`, lecture REST non authentifiée sur `ledger_transactions` rejetée HTTP **`403`**.
- **Index composites Production :** **`64/64 READY`** (`nextPageToken = NONE`).

---

## 2. Cartographie des parcours authentifiés & dépendances Firestore (Phase 2)

| # | Parcours | Route UI | Composant frontend | Service / Hook / Repo | Collection(s) | Type de requête | Filtre tenant & index | Rôle minimal | Comportement `permission-denied` / états UI |
|---|---|---|---|---|---|---|---|---|---|
| 1 | **Finance / Grand Livre** | `/dashboard?tab=ledger` | `ConnectedFinanceLedger` / `FinanceLedger` | `LedgerRepository.listByBusiness` & `listByBusinessPaginated`, `useLedgerTransactions`, `useRealtimeEnterpriseSync` | `ledger_transactions` | `list` (`getDocs` + `onSnapshot`) | `where("business_id", "==", businessId)` + `where("date", ">=/<=")` + `orderBy("date", "desc")` (index `READY`) | `OWNER`, `MANAGER`, `ACCOUNTANT`, `AUDITOR`, rôles caisse | `LedgerRepository.listByBusiness` logue via `handleFirestoreError` et retourne `[]` (voir Risque O-01) ; états loading/empty gérés par le tableau |
| 2 | **Comptabilité & Rapprochement** | `/dashboard?tab=ledger` (sous-vues Comptabilité / Rapprochement) | `ConnectedFinanceLedger`, `BankReconciliationConsole` | `LedgerRepository`, `AccountingPeriodService` (API Admin SDK), `BankReconciliationAdminService` (API Admin SDK) | `ledger_transactions`, `accounting_periods`, `bank_reconciliations`, `cash_settlements` | `list` client + requêtes Admin SDK backend | `business_id == businessId` | `OWNER`, `ACCOUNTANT`, `AUDITOR` (lecture) | Erreurs API affichées en bannière ; erreurs Firestore loguées en console |
| 3 | **Trésorerie / Caisse** | `/dashboard?tab=cash` | `ConnectedFinanceLedger` (mode `cash`) | `CashManagementRepository`, `CashContainerAdminService` (API) | `ledger_transactions`, `cash_tills`, `branch_safes`, `till_sessions`, `internal_transfers` | `list` (`getDocs`) + API Admin SDK | `where("business_id", "==", cleanBusinessId)` | `JUNIOR_TELLER`+ / `OWNER` / `MANAGER` / `AUDITOR` (lecture) | Refus d'écriture client strict (`false`) ; lecture tenant autorisée via `canReadLedgerTransaction` |
| 4 | **Analytics / BI & Vue d'ensemble** | `/dashboard?tab=dashboard` | `ConnectedBusinessIntelligence` | `useAnalyticsSubscriptions`, `AnalyticsRepository` | `ledger_transactions`, `employees`, `attendance_records`, `payroll_records` | `list` (`onSnapshot`, `limit(500)`) | `tenantQuery(..., businessId, limit(500))` | `OWNER`, `MANAGER`, `ACCOUNTANT`, `AUDITOR` | `loadingStates.tx` ; pas de bannière dédiée sur erreur `onSnapshot` (voir O-01/O-02) |
| 5 | **Rapports financiers** | `/dashboard?tab=reports` | `ConnectedFinanceLedger` (mode `reports`) / `useBIExport` | `LedgerRepository`, `useLedgerTransactions`, `POST /api/governance/export` | `ledger_transactions`, `payroll_records` | `list` + export serveur | `where("business_id", "==", businessId)` + filtres période `startDate`/`endDate` | `OWNER`, `MANAGER`, `ACCOUNTANT`, `AUDITOR` | Export individuel paie bloqué côté serveur selon matrice RBAC |
| 6 | **Filtres de période, pagination & tri** | `/dashboard?tab=ledger` & `?tab=reports` | `ConnectedFinanceLedger`, `VirtualizedTable` | `LedgerRepository.listByBusinessPaginated` (`PaginatedRepository`), `LedgerFilterEngine` | `ledger_transactions` | `list` curseur (`startAfter`, `pageSize=50`, `orderBy("date", "desc")`) | `where("business_id", "==", businessId)` + `date >= / <=` + `branchId in [...]` (1 seul `in`, index `READY`) | Rôles ledger autorisés | Tri déterministe `date DESC` ; filtre client `filterLedgerTransactions` en complément |
| 7 | **Employee Space (Ventes, Finances, Ma Présence, Ma Paie)** | `/dashboard?tab=employeeSpace` | `MyWorkspace` (`MySalesSection`, `MyFinancesSection`, `MyAttendanceSection`, `MyPayrollSection`) | `WorkspaceOperationsAdminService` (`/api/workspace/*`), `/api/attendance/*`, `BadgeAdminService` | `ledger_transactions` (propres ventes), `expense_claims`, `attendance_records`, `employee_badges` | API Admin SDK + lectures Firestore filtrées par `employeeId` | `where("business_id", "==", bizId)` + `where("employeeId", "==", empId)` (index `READY`) | `EMPLOYEE` (strictement ses propres données) | Isolé par `isSelfEmployeeRecord` + API serveur ; un listener global tenant-wide éventuel en arrière-plan peut loguer `permission-denied` attendu (voir O-03) |
| 8 | **Administration Plateforme** | `/admin` | `SuperAdminPlatform` | Services Super Admin | `businesses`, `subscriptions`, `businesses/{id}/settings/features` | `get` / `list` cross-tenant | `isSuperAdmin()` uniquement | `SUPER_ADMIN` | Refusé à tout `OWNER` / rôle tenant |

---

## 3. Matrice rôles / parcours attendue

| Rôle | `/dashboard?tab=dashboard` | `/dashboard?tab=ledger` | `/dashboard?tab=reports` | `/dashboard?tab=employeeSpace` | `/admin` |
|---|---|---|---|---|---|
| `OWNER` | Lecture tenant | Lecture tenant (+ actions autorisées via API) | Lecture tenant | Propre espace | **REFUSÉ** |
| `MANAGER` | Lecture tenant/agence | Lecture tenant/agence | Lecture selon scope | Propre espace | **REFUSÉ** |
| `ACCOUNTANT` | Lecture financière | Lecture financière (sans privilèges admin `OWNER`) | Lecture financière | Propre espace | **REFUSÉ** |
| `AUDITOR` | Lecture seule | Lecture seule (`ledger_transactions` sans erreur 1 000 expr.) | Lecture seule | Propre espace | **REFUSÉ** |
| `EMPLOYEE` | Bloqué / limité | **REFUSÉ** (pas de ledger société) | **REFUSÉ** | **Ses propres données uniquement** | **REFUSÉ** |
| `SUPER_ADMIN` | Plateforme | Cross-tenant plateforme | Plateforme | N/A | **AUTORISÉ** |

---

## 4. Protocole de smoke tests supervisés (Phase 3 — READ-ONLY, 10–15 min)

> **Règles de sécurité pendant le test :** utiliser une fenêtre de navigation privée par rôle, ouvrir **DevTools → Onglets Console & Network (cocher "Disable cache")** avant de charger chaque page, ne réaliser **aucune création/modification/suppression**, et ne jamais copier de mot de passe, jeton, cookie ou donnée personnelle.

| Test | Rôle | URL exacte | Action READ-ONLY | Résultat attendu | Résultat interdit | Preuve non sensible à noter |
|---|---|---|---|---|---|---|
| **T1** | `OWNER` | `https://finopsht.vercel.app/dashboard?tab=ledger` puis `?tab=dashboard` puis `?tab=reports` | Charger chaque onglet ; appliquer un filtre de période (ex. mois en cours) ; paginer si > 50 lignes | Chargement réseau Firestore (non mis en cache), écritures du tenant affichées, tri par date DESC, filtres actifs | Erreur `permission-denied`, écran bloqué, données d'un autre tenant | `PASS/FAIL` + nombre de lignes affichées + `0` erreur `permission-denied` en console |
| **T2** | `OWNER` | `https://finopsht.vercel.app/admin` | Tenter d'ouvrir `/admin` | Accès refusé / redirection hors console plateforme | Affichage de la liste des tenants plateforme ou édition des plans | `PASS/FAIL` + comportement observé (redirection / accès refusé) |
| **T3** | `MANAGER` | `https://finopsht.vercel.app/dashboard?tab=dashboard` puis `?tab=ledger` | Consulter les KPIs et transactions de son périmètre | Données du tenant/agence chargées sans erreur `permission-denied` | Accès aux paramètres gouvernés OWNER ou à une autre entreprise | `PASS/FAIL` + `0` erreur `permission-denied` |
| **T4** | `ACCOUNTANT` *(si compte existant)* | `https://finopsht.vercel.app/dashboard?tab=ledger` puis `?tab=reports` | Consulter le Grand Livre, les périodes comptables et les rapports | Lecture financière complète de son tenant sans erreur | Accès à `/admin` ou aux droits d'administration `OWNER` | `PASS/FAIL` + `0` erreur `permission-denied` |
| **T5** | `AUDITOR` *(si compte existant)* | `https://finopsht.vercel.app/dashboard?tab=ledger` puis `?tab=dashboard` | Ouvrir le Grand Livre et le Dashboard | Lecture complète en **lecture seule** ; **aucune erreur `maximum of 1000 expressions`** ni `permission-denied` sur `ledger_transactions` | Erreur `permission-denied`, erreur 1 000 expressions, ou bouton d'écriture actif | `PASS/FAIL` + confirmation `0` erreur Firestore en console |
| **T6** | `EMPLOYEE` | `https://finopsht.vercel.app/dashboard?tab=employeeSpace` | Consulter `Ma Présence` (historique + badge) et `Ventes` / `Finances` | Seules ses propres présences, son propre badge et ses propres ventes/notes de frais s'affichent | Affichage d'un collègue, d'un autre tenant, ou du Grand Livre global société | `PASS/FAIL` + confirmation isolation stricte (propre données uniquement) |
| **T7** | `SUPER_ADMIN` | `https://finopsht.vercel.app/admin` | Ouvrir la console plateforme (liste tenants / plans) | Chargement normal distinct du rôle `OWNER` | Erreur `permission-denied` ou perte d'accès plateforme | `PASS/FAIL` + chargement console confirmé |

---

## 5. Observabilité, gestion d'erreurs & risques détectés (Phase 4)

Aucun risque **P0** ni **P1** détecté. Quatre points d'observabilité **P2** identifiés en lecture seule (aucune modification de code dans cette Gate) :

| ID | Gravité | Fichier | Constat | Impact sur la validation supervisée |
|---|---|---|---|---|
| **O-01** | **P2** | `src/repositories/LedgerRepository.ts:224-227`, `src/hooks/useLedgerTransactions.ts:26`, `src/hooks/useRealtimeEnterpriseSync.ts:61-63` | `listByBusiness` retourne `[]` après `handleFirestoreError`, `useLedgerTransactions` ignore `error`/`loading` et `useRealtimeEnterpriseSync` logue uniquement `console.warn`. Un `permission-denied` peut donc ressembler visuellement à un état vide (`0` lignes). | **Mitigation intégrée au protocole :** vérifier systématiquement l'onglet Console DevTools + Network ("Disable cache") à chaque test. |
| **O-02** | **P2** | `src/hooks/useAnalyticsSubscriptions.ts:120` | `tenantQuery(collection(db, "ledger_transactions"), businessId, limit(500))` ne spécifie pas `orderBy("date", "desc")` côté Firestore avant `limit(500)` (tri effectué en mémoire après récupération). | Sans impact tant que le tenant a < 500 écritures GL ; à harmoniser avec `orderBy("date", "desc")` ultérieurement. |
| **O-03** | **P2** | `src/hooks/useRealtimeEnterpriseSync.ts:52-63` | Si monté pour un rôle `EMPLOYEE`, le listener global `where("business_id", "==", business_id)` sur `ledger_transactions` reçoit un `permission-denied` légitime (sécurité Gate 14D). | Comportement de sécurité attendu ; seul `MyWorkspace` (Employee Space) doit charger sans erreur pour `EMPLOYEE`. |
| **O-04** | **P2** | `src/domains/organization/services/MasterDataSynchronizationService.ts:214,271,344,405` | Interroge `where("businessId", "==", businessId)` avant de retomber sur `where("business_id", "==", businessId)`. | Sans impact sur les parcours de lecture quotidiens (utilisé uniquement lors de synchronisations master data admin). |

---

## 6. Tests techniques & scénarios restant à la main du propriétaire (Phase 5)

- **Tests techniques :** code strictement inchangé depuis Gate 14E (`f676ed784d982d09c4d54e43e69881f0edaaaeef`, `git diff --check` = `0`). Les preuves Gate 14E restent pleinement valides : `Gate12FirestoreRulesEmulator` (**2/2 PASS**), `Gate14BFirestoreRulesRbacMatrix` (**9/9 PASS**), `P025FirestoreFinancialRules` (**5/5 PASS**), `npx tsc --noEmit` (**PASS**), `npm run build` (**PASS**).
- **Intervention humaine restante :** exécution des tests supervisés **T1 à T7** (Section 4) par le propriétaire sur `https://finopsht.vercel.app` avec ses comptes autorisés existants (en priorité `OWNER`, `MANAGER`, `EMPLOYEE`, `SUPER_ADMIN`, puis `ACCOUNTANT`/`AUDITOR` dès qu'un compte de ces rôles est utilisé).

---

## 7. Verdict final

**`GATE 14F PASS`** — Baseline confirmée, 8 parcours `ledger_transactions` cartographiés, observabilité vérifiée (0 P0/P1, 4 points P2 documentés) et protocole de smoke tests supervisés READ-ONLY prêt à être exécuté.
