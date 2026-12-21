# FINOPS ERP — GATE 17A : DEEP DASHBOARD & PERFORMANCE INTELLIGENCE AUDIT

**Date de l'audit :** 16 décembre 2026  
**Périmètre :** `/dashboard` (`https://finopsht.vercel.app/dashboard`) et `/dashboard?tab=performance` (`https://finopsht.vercel.app/dashboard?tab=performance`)  
**Mode :** **STRICTEMENT READ-ONLY** (aucun fichier source, test, règle Firestore, index ou donnée de production modifié)  
**Verdict final :** **`GATE 17A FAILED`**

---

## 1. Résumé exécutif

L'audit approfondi des deux vues décisionnelles majeures de FINOPS ERP — le **Dashboard général** (`/dashboard`) et le **Performance Intelligence Center / PIC** (`/dashboard?tab=performance`) — révèle que, malgré un moteur analytique central (`AnalyticsEngine.generateSnapshot`) solide et couvert par 278 tests unitaires passants sur ses calculs de base, **l'intégration des deux vues présente des ruptures critiques d'intégrité financière, de gouvernance RBAC, d'isolation de branche et de cohérence SSOT**.

Les constats majeurs justifiant le verdict **`GATE 17A FAILED`** sont :

1. **Fabrication de chiffres financiers et double-comptage salarial dans le Pont de Réconciliation PIC (`P0` — `G17A-P0-01`) :** `PICExpertView.tsx:36` appelle `useCashBasisBI()` sans aucun argument, ce qui fige la plage de dates sur un intervalle codé en dur (`2026-08-01` → `2026-08-31`) et la devise sur `HTG` (`useCashBasisBI.ts:24-25`). De plus, `PICExpertView.tsx:40` fabrique un revenu accrual synthétique par un multiplicateur arbitraire (`cashVm.executive.totalCashIn * 1.15`) dès que `totalRevenue === 0`, et `PICExpertView.tsx:48` soustrait `(accrualPay + accrualExp)` alors que `accrualExp` (`metrics.kpis.totalExpenses`) inclut déjà la masse salariale (`AnalyticsEngine.ts:1858, 1864`), produisant un **double-comptage de la paie**.
2. **Contradictions RBAC bloquantes et failles de contrôle d'accès (`P1` — `G17A-P1-01`, `G17A-P1-02`) :**
   - Sur `/dashboard`, `BusinessIntelligence.tsx:93` code en dur `OWNER | MANAGER | SUPER_ADMIN | ADMIN`, **bloquant illégitimement `ACCOUNTANT` et `AUDITOR`** (« Accès Refusé ») alors que `PermissionService.ts:484, 518, 1271`, `routeResolver.ts:195-232` et `DashboardShell.tsx:266` leur accordent l'accès.
   - Sur `/dashboard?tab=performance`, `DashboardShell.tsx:260-266` n'applique **aucun garde `PermissionService`** sur l'onglet `performance` et `PerformanceIntelligenceCenter.tsx` ne vérifie pas le rôle en interne, tandis que `RouteGuards.tsx` (`PicRoute`) autorise `SUPERVISOR`, `ACCOUNTANT` et `AUDITOR` en contradiction directe avec `PermissionService.ts:364, 486, 517-520, 1273`.
   - Dans `firestore.rules`, les collections `analytics_snapshots` (`:1680`), `financial_snapshots` (`:1581`), `invoices` (`:2554`) et `*_performance_snapshots` (`:2401-2423`) sont lisibles (`allow get, list`) par **tout membre du tenant** (`isTenantScoped`), incluant `EMPLOYEE` et `TELLER`.
3. **Absence de verrouillage de branche et fuite inter-branches dans PIC (`P1` — `G17A-P1-03`) :** Contrairement à `/dashboard` (`useBIUIState.ts:15-38`), PIC initialise `branchId = "ALL"` pour tous les rôles (y compris `MANAGER` et `SUPERVISOR`) et `selectFilteredDataSet` (`src/domains/performance/selectors/index.ts:91-99, 139-147`) laisse fuiter les enregistrements sans `branchId`/`departmentId` dans chaque branche filtrée.
4. **Rupture SSOT structurelle entre `/dashboard` et `/dashboard?tab=performance` (`P1` — `G17A-P1-04`, `G17A-P1-05`) :**
   - `selectors/index.ts:101, 149` teste `(filters as any).accountingMode === "CASH"` au lieu de `filters.accountingBasis === "CASH"` : le pré-filtrage `CASH` est **toujours inactif** dans PIC.
   - `PerformanceRepository.ts` ne charge jamais `invoices`, `payroll_cycles` ni `employee_contracts` ; `selectors/index.ts` injecte des tableaux vides (`[]`), omet `businessSettings` et `filterOperationalEmployees`, et passe des tableaux déjà coupés par date à `AnalyticsEngine.generateSnapshot`, détruisant les comparaisons `N-1` et le cumul `cashOnHand`.
5. **Désynchronisation multi-devises généralisée (`P1` — `G17A-P1-06`) :** `BusinessContext.tsx:216` initialise `selectedCurrency = "USD"` sans jamais l'exposer à un sélecteur actif (`setSelectedCurrency` n'est appelé nulle part dans `src/`), tandis que `ExecutiveFilterContext.tsx:63` utilise `filters.currency = "HTG"`. `useBIDataAggregation.ts:86` lit le premier, `BIExecutiveKpis.tsx:64` lit le second, `BISimplifiedView` / `PICSimplifiedView` / `PICExpertView` codent `"HTG"` en dur, et `BICostCenterTab.tsx:101` divise une dépense convertie en USD par un total en HTG (~135× d'erreur sur les pourcentages).
6. **Fuite de filtrage Phase 7, contournement de masquage AI CFO en fallback, requêtes Firestore non bornées et `tsc --noEmit` en échec (`P1`/`P2`).**

**Synthèse des anomalies confirmées :** **1 × P0**, **7 × P1**, **12 × P2**, **6 × P3** (26 anomalies documentées avec preuves exactes).

---

## 2. SHA Git et identité Production

### 2.1 État Git et environnement local

| Paramètre | Attendu (brief) | Constaté dans l'environnement d'audit | Statut |
|---|---|---|---|
| Dépôt local | `C:\Users\yjanvier\Documents\finopsht\finopsht` | `/app/applet` (conteneur Linux isolé AI Studio) | **DIVERGENT (sandbox)** |
| Dépôt Git (`.git`) | Branche `main` | Absent (`fatal: not a git repository`) | **NON VÉRIFIABLE** |
| `HEAD` local | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` | Indisponible sans `.git` | **NON VÉRIFIABLE** |
| `origin/main` | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` | Indisponible sans `.git` | **NON VÉRIFIABLE** |
| `git diff --check` | Propre | Non exécutable sans `.git` | **NOT_VERIFIED** |

> **Transparence méthodologique :** L'environnement d'exécution ne contient pas le dossier `.git` ; il est donc impossible d'attester cryptographiquement que le snapshot source de `/app/applet` correspond exactement au commit `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0`. En revanche, la taille exacte du bundle HTML produit par `npm run build` local (`dist/index.html` = `3 352` octets / `3.35 kB`) correspond à l'octet près au `content-length: 3352` servi par Production Vercel.

### 2.2 Identité Production (`https://finopsht.vercel.app`)

Contrôle HTTP non authentifié exécuté via `curl -sSI https://finopsht.vercel.app/dashboard` :

| En-tête HTTP / Attribut | Valeur constatée | Observation |
|---|---|---|
| Statut HTTP | `HTTP/2 200` | SPA shell servi correctement |
| `server` | `Vercel` | Hébergement confirmé |
| `x-vercel-cache` | `HIT` | Cache edge actif |
| `etag` | `"a451559dac61e6061cffd3b872f9fd7e"` | Identité exacte du build SPA déployé |
| `last-modified` | `Wed, 16 Dec 2026 14:08:02 GMT` | Build déployé le jour de l'audit |
| `content-type` | `text/html; charset=utf-8` | Shell SPA React |
| `content-length` | `3352` | Identique au `dist/index.html` local |
| `strict-transport-security` | `max-age=63072000; includeSubDomains; preload` | HSTS strict présent |
| `access-control-allow-origin` | `*` | En-tête CORS permissif sur le shell HTML |
| Session navigateur authentifiée | Non disponible dans le conteneur | Parcours runtime authentifié production marqué `NOT_VERIFIED` |

---

## 3. Cartographie technique

### 3.1 Graphe de dépendances — Route `/dashboard`

```text
AppRouter.tsx (/dashboard)
 └─ ProtectedRoute (auth + onboarding)
     └─ DashboardShell.tsx (activeTab = searchParams.get("tab") || defaultTab)
         ├─ [RBAC Gate] PermissionService.can("bi.read") (ligne 266)
         └─ ConnectedBusinessIntelligence.tsx (lazy chunk 1 012,93 kB)
             ├─ Contexts: BusinessContext, IdentityContext, ExecutiveFilterContext
             └─ BusinessIntelligence.tsx
                 ├─ [RBAC Gate HARDCODÉ] ligne 93 (OWNER|MANAGER|SUPER_ADMIN|ADMIN)
                 ├─ useBIUIState.ts (branch lock MANAGER, viewMode, activeTab, dates)
                 ├─ useBIDataAggregation.ts (1 402 lignes — appelle AnalyticsEngine + FX + Phase 6D + Phase 7)
                 │   ├─ useCashBasisSnapshot.ts (AnalyticsFilterContext + FX)
                 │   └─ useAccrualBasisSnapshot.ts (AnalyticsFilterContext + FX)
                 ├─ useBIAiAdvisor.ts (auto-fire POST /api/cfo/analyze + ForensicLog)
                 ├─ useBIExport.ts (CSV / PDF / Excel)
                 ├─ BIFiltersHeader.tsx (période, branche, dept, employé, devise, basis, mode)
                 ├─ [Mode SIMPLIFIED] BISimplifiedView.tsx
                 └─ [Mode EXPERT]
                     ├─ tab="executive": BIExecutiveKpis.tsx + ExecutiveIntelligenceCenter.tsx + BIBranchDepartmentSection.tsx
                     ├─ tab="payroll": BIPayrollTab.tsx
                     ├─ tab="cost_centers": BICostCenterTab.tsx
                     ├─ tab="workforce": WorkforceIntelligenceFramework.tsx (1 799 lignes)
                     ├─ tab="predictive": PredictiveIntelligenceCenter.tsx (1 028 lignes)
                     ├─ tab="ai_reports": BIAiReportsTab.tsx
                     └─ [OWNER] BIOwnerTelemetryPanel.tsx
```

### 3.2 Graphe de dépendances — Route `/dashboard?tab=performance`

```text
AppRouter.tsx (/dashboard?tab=performance)  [et route directe /performance via PicRoute]
 └─ DashboardShell.tsx (activeTab === "performance")
     ├─ [ABSENCE DE GATE PermissionService dans DashboardShell.tsx:260-266 !]
     └─ PerformanceIntelligenceCenter.tsx (lazy chunk 137,90 kB — aucun check RBAC interne)
         ├─ Contexts: BusinessContext, IdentityContext, I18n
         ├─ usePerformanceData.ts (état local isolé: period="30d", branchId="ALL", accountingBasis="CASH")
         │   ├─ PerformanceRepository.fetchRawPerformanceData() (8 requêtes Firestore non bornées)
         │   ├─ Fallback silencieux sur BusinessContext en cas d'erreur
         │   ├─ selectors/index.ts:
         │   │   ├─ selectFilteredDataSet() (bug accountingMode vs accountingBasis + fuite untagged)
         │   │   ├─ selectSimplifiedMetrics() -> AnalyticsEngine.generateSnapshot (pass 1)
         │   │   ├─ selectExpertMetrics() -> selectSimplifiedMetrics() (pass 2) + generateSnapshot (pass 3)
         │   │   └─ selectCashBasisExpertMetrics() -> generateSnapshot (pass 4 — JAMAIS AFFICHÉ)
         │   └─ CurrencyRateRepository.getRatesForPeriod() (FX)
         ├─ FilterToolbar.tsx (période, branche, dept, mode, basis, refresh)
         ├─ [Mode SIMPLIFIED] PICSimplifiedView.tsx
         └─ [Mode EXPERT] PICExpertView.tsx
             ├─ useCashBasisBI() [APPEL SANS ARGUMENTS -> dates 2026-08-01..2026-08-31 + HTG !]
             └─ OperationalRiskAuditPanel.tsx
```

### 3.3 Tableau des composants principaux

| Composant / Module | Fichier | Lignes | Rôle principal | Sources de données / Hooks | Constat clé |
|---|---|---|---|---|---|
| `DashboardShell` | `src/components/DashboardShell.tsx` | ~680 | Coque applicative, résolution `?tab=`, navigation latérale | `useNavigation`, `PermissionService`, `BusinessContext` | Gate `bi.read` sur `dashboard`, **aucun gate** sur `performance` |
| `ConnectedBusinessIntelligence` | `src/components/ConnectedBusinessIntelligence.tsx` | ~110 | Adaptateur `BusinessContext` → `BusinessIntelligence` | `useBusinessContext`, `useIdentity` | Ne propage pas `ledgerError`, `hasError`, `retryLedgerTransactions` |
| `BusinessIntelligence` | `src/components/BusinessIntelligence.tsx` | ~590 | Orchestrateur `/dashboard` (modes Simplifié/Expert, 6 onglets) | `useBIUIState`, `useBIDataAggregation`, `useBIAiAdvisor`, `useBIExport` | RBAC hardcodé ligne 93 bloque `ACCOUNTANT`/`AUDITOR`; écriture directe `setDoc("analytics_snapshots")` ligne 246 |
| `useBIDataAggregation` | `src/components/bi/hooks/useBIDataAggregation.ts` | 1 402 | Agrégation KPI, FX, Cash/Accrual, Phase 6D, Phase 7 | `AnalyticsEngine`, `CurrencyRateRepository`, `BusinessContext.selectedCurrency` | Lit `selectedCurrency` (`"USD"` figé), fuite filtres Phase 7 (`:1326`), recalcule un snapshot en doublon d'`AnalyticsContext` |
| `BIExecutiveKpis` | `src/components/bi/components/BIExecutiveKpis.tsx` | ~380 | Cartes KPI Exécutives (CA, Dépenses, Résultat, Trésorerie, Paie) | `execFilters.currency`, `AnalyticsSnapshot` | Lit `execFilters.currency` alors que `useBIDataAggregation` lit `BusinessContext.selectedCurrency` |
| `BISimplifiedView` | `src/components/bi/components/BISimplifiedView.tsx` | ~540 | Vue dirigeant simplifiée | `metrics`, `snapshot`, `execFilters` | Devise `"HTG"` hardcodée; `Math.max(0, netProfit)` masque les pertes (`:111`); i18n `en` manquant |
| `BICostCenterTab` | `src/components/bi/components/BICostCenterTab.tsx` | ~220 | Ventilation des dépenses par centre de coûts | `costCenterBreakdown`, `totalExpenses` | Division USD / HTG à la ligne 101 (~135× d'erreur sur `%`) |
| `useBIAiAdvisor` | `src/components/bi/hooks/useBIAiAdvisor.ts` | ~195 | Appels AI CFO & journalisation forensique | `POST /api/cfo/analyze`, `onAddForensicLog` | Auto-fire sur montage & chaque changement branche/dept (`:116-120`) même hors onglet `ai_reports` |
| `BIOwnerTelemetryPanel` | `src/components/bi/components/BIOwnerTelemetryPanel.tsx` | ~110 | Panneau télémétrie propriétaire | Valeurs statiques hardcodées | Affiche `"OPTIMAL (In-Memory Cache)"` factice (violation règle Clean UI) |
| `PerformanceIntelligenceCenter` | `src/pages/PerformanceIntelligenceCenter.tsx` | ~240 | Orchestrateur `/dashboard?tab=performance` | `usePerformanceData`, `useBusinessContext` | Aucun contrôle RBAC interne; détruit `cashBasisMetrics` sans l'afficher; pas de bouton Retry dans la bannière d'erreur |
| `usePerformanceData` | `src/hooks/usePerformanceData.ts` | ~420 | État filtres local, fetch Firestore, mémoïsation sélecteurs | `PerformanceRepository`, `selectors/index.ts`, `CurrencyRateRepository` | Pas de lock branche pour `MANAGER`; périodes non calendaires (`7d`=8j, `30d`=31j); 4 passes `AnalyticsEngine` |
| `PerformanceRepository` | `src/repositories/PerformanceRepository.ts` | ~130 | Lecture brute Firestore pour PIC | `getDocs` direct sur 8 collections | 8 requêtes **non bornées** (sans `limit`, `orderBy`, ni plage de dates); 6 séquentielles; erreurs avalées silencieusement |
| `selectors/index.ts` | `src/domains/performance/selectors/index.ts` | ~760 | Filtrage dataset & projection métriques PIC | `AnalyticsEngine.generateSnapshot` | Bug `accountingMode` vs `accountingBasis`; fuite docs sans `branchId`; `invoices/payrollCycles/contracts = []`; scores factices `|| 80` / `|| 85` |
| `PICSimplifiedView` | `src/components/performance/PICSimplifiedView.tsx` | ~250 | Vue PIC simplifiée | `simplifiedMetrics` | `id="kpi-card-payroll"` affiche le CA (`:34`); devise `"HTG"` hardcodée; trace `totalExpenses` (incluant paie) à côté de `totalPayroll` |
| `PICExpertView` | `src/components/performance/PICExpertView.tsx` | ~380 | Vue PIC expert + Pont Accrual/Cash + Risques | `expertMetrics`, `useCashBasisBI()` | **P0** : `useCashBasisBI()` sans args (`2026-08`), `* 1.15` fabriqué (`:40`), double-comptage paie (`:48`) |
| `AnalyticsEngine` | `src/domains/analytics/services/AnalyticsEngine.ts` | 3 241 | Moteur canonique SSOT des KPI financiers & RH | Transactions, Paie, Présence, Contrats, Factures, FX | Logique financière canonique bien testée, mais dépend entièrement de la qualité des entrées non tronquées |

---

## 4. Audit Dashboard (`/dashboard`)

### 4.1 Parcours d'accès et cycle de vie
- **Résolution :** `/dashboard` monte `DashboardShell` → `ConnectedBusinessIntelligence` → `BusinessIntelligence`.
- **Filtrage initial :** `useBIUIState.ts:15-38` verrouille correctement `selectedBranchId` sur `currentBranch.id` pour un `MANAGER` (verrouillage UI confirmé dans `BIFiltersHeader.tsx:160`).
- **Chargement et erreurs :** `ConnectedBusinessIntelligence.tsx:24-34` extrait les collections de `BusinessContext` mais **n'injecte ni `ledgerError`, ni `hasError`, ni `retryLedgerTransactions`** dans `BusinessIntelligence`. Si `useLedgerTransactions` échoue (erreur réseau, index manquant, refus Firestore), le Dashboard affiche silencieusement des KPI à `0` comme s'il n'y avait aucune vente ni dépense.
- **Écriture directe UI vers Firestore :** `BusinessIntelligence.tsx:246` appelle directement `setDoc(getDbDoc("analytics_snapshots", snapId), ...)` depuis le composant React, en violation de la règle Repository Pattern (`GEMINI.md §7`), avec une date générée en UTC (`new Date().toISOString().split("T")[0]`) et `turnoverRate: 0` codé en dur.

### 4.2 Audit fonctionnel par mode et onglet
1. **Mode Simplifié (`BISimplifiedView.tsx`) :**
   - Montants formatés en `"HTG"` en dur (`:296, 318, 340, 422, 426, 473-477, 511-512`), ignorant complètement le sélecteur USD.
   - Graphique de rentabilité (`:111`) : `Math.max(0, netProfit)` **écrase les pertes à zéro**, cachant visuellement une exploitation déficitaire.
   - Sélecteur de période rapide (`:213-236`) utilisant `.toISOString().split("T")[0]` sur `new Date(...)` local (décalage J-1 / J+1 selon fuseau).
2. **Onglet Exécutif (`BIExecutiveKpis.tsx`, `ExecutiveIntelligenceCenter.tsx`, `BIBranchDepartmentSection.tsx`) :**
   - `BIExecutiveKpis.tsx:64` lit `execFilters.currency` (qui bascule bien entre `HTG` et `USD` via `BIFiltersHeader`), mais `useBIDataAggregation.ts:86` lit `BusinessContext.selectedCurrency` (bloqué à `"USD"` par défaut à `BusinessContext.tsx:216`). Résultat : incohérence permanente entre les sous-agrégats de `useBIDataAggregation` et l'affichage de `BIExecutiveKpis`.
   - `ExecutiveIntelligenceCenter.tsx` reçoit `snapshotOverride`, `cashSnapshot` et `accrualSnapshot`, et convertit correctement les montants via `NormalizedAmountResolver.convertFromHTG` lorsque `usdToHtgRate > 0`.
3. **Onglet Paie (`BIPayrollTab.tsx`) :**
   - Textes français en dur sans i18n complet ; dépend des données agrégées de `useBIDataAggregation`.
4. **Onglet Centres de coûts (`BICostCenterTab.tsx`) :**
   - **Bug arithmétique critique (`:101`) :** En mode USD, `data.value` est converti en USD alors que `totalExpenses` reste en HTG dans le calcul de part (`(data.value / totalExpenses) * 100`), donnant des pourcentages ~135× trop faibles (ex. `0.4 %` au lieu de `54 %`).
5. **Onglet Workforce (`WorkforceIntelligenceFramework.tsx`) :**
   - Reçoit `snapshotOverride` mais consomme `transactions`, `employees`, `contracts`, `attendanceLogs` depuis `AnalyticsContext` (`:82-87`), dont le scope de filtre peut diverger de `useBIDataAggregation`.
   - Phase 7 Labor Economics (`useBIDataAggregation.ts:1326`) passe `transactions: ledgerTransactions || filteredTx || []` : `ledgerTransactions` étant un tableau (toujours *truthy*), **les filtres branche, département, employé et base comptable sont totalement contournés**.
6. **Onglet Prédictif (`PredictiveIntelligenceCenter.tsx`) :**
   - Consomme `useAnalytics()` (`AnalyticsContext`) au lieu du snapshot filtré de `useBIDataAggregation`.
   - Initialise 4 budgets mensuels **hardcodés en mémoire** (`180 000`, `70 000`, `30 000`, `20 000 HTG`, lignes 89-94) non persistés en base.
7. **Onglet Rapports IA (`BIAiReportsTab.tsx` + `useBIAiAdvisor.ts`) :**
   - `useBIAiAdvisor.ts:116-120` déclenche automatiquement `handleGenerateAiReport()` à chaque montage de `/dashboard` et à chaque changement de `selectedBranchId` / `selectedDeptId`, **même lorsque l'utilisateur n'ouvre jamais l'onglet IA**, générant un appel réseau `POST /api/cfo/analyze` lourd (jusqu'à 500 employés, 1 000 écritures, 1 000 présences, 500 paies) et une entrée `ForensicLog` `AUDIT_GRADE` parasite à chaque clic de filtre.
8. **Exports (`useBIExport.ts`) :**
   - **Bug de colonnes CSV (`:183-185`) :** Exporte `bm.attendanceRate` sous l'en-tête `"Marge de Rentabilité"` et duplique `bm.efficiencyScore` ; ligne 190 hardcode `""`, `0`, `0` pour `Role`, `Absences`, `Avances`.
   - Point positif : échappement anti-injection de formules CSV (`escapeCsvCell`) présent.
9. **Panneau Télémétrie (`BIOwnerTelemetryPanel.tsx`) :**
   - Affiche des indicateurs système factices hardcodés (`"OPTIMAL (In-Memory Cache)"`, `:20-90`) visibles par l'`OWNER`.

---

## 5. Audit Performance Intelligence (`/dashboard?tab=performance`)

### 5.1 Architecture réelle et écarts par rapport au SSOT
- **État de filtres isolé :** `usePerformanceData.ts` maintient son propre `useState` (`period: "30d"`, `branchId: "ALL"`, `departmentId: "ALL"`, `accountingBasis: "CASH"`, `viewMode: "SIMPLIFIED"`), totalement déconnecté d'`ExecutiveFilterContext` et d'`AnalyticsFilterContext`.
- **Aucune synchronisation inter-onglets :** Changer la période, la branche ou la devise sur `/dashboard` puis passer sur `/dashboard?tab=performance` réinitialise l'affichage à `30d / ALL / CASH / HTG`.
- **Chargement Firestore redondant et non borné :** `PerformanceRepository.fetchRawPerformanceData(businessId)` (`src/repositories/PerformanceRepository.ts:28-107`) recharge intégralement depuis Firestore 8 collections déjà en grande partie synchronisées dans `BusinessContext`, **sans `limit()`**, **sans `orderBy()`**, **sans filtre de date** et **sans filtre de branche**, dont 6 `await` séquentiels.
- **Avalement silencieux d'erreurs :** `PerformanceRepository.ts` capture les erreurs de `attendance_records`, `attendance_logs` et `analytics_snapshots` avec `.catch(() => ({ docs: [] }))`, masquant une panne d'autorisation ou réseau en affichant un taux de présence nul.
- **Bannière d'erreur sans action de reprise :** Lorsque `PerformanceRepository` échoue, `usePerformanceData.ts:285-295` bascule silencieusement sur les données `BusinessContext` tout en exposant `error`, mais `PerformanceIntelligenceCenter.tsx:121-126` affiche un bandeau rouge **sans bouton « Réessayer »** directement lié.

### 5.2 Défauts critiques dans les vues PIC
1. **Vue Simplifiée (`PICSimplifiedView.tsx`) :**
   - Ligne 34 : la carte Chiffre d'Affaires porte l'attribut DOM `id="kpi-card-payroll"` (collision sémantique et risque pour tests E2E/DOM).
   - Lignes 46, 113, 136 : devise `"HTG"` codée en dur sans conversion.
   - Graphique comparatif : trace `totalExpenses` (qui **inclut** la masse salariale dans `AnalyticsEngine`) libellé `"Dépenses Opérationnelles"` à côté de `totalPayroll` (`"Masse Salariale"`), trompant l'utilisateur en lui faisant croire que les deux barres sont mutuellement exclusives.
2. **Vue Expert (`PICExpertView.tsx`) — DÉFAUT P0 :**
   - Ligne 36 : `const cashVm = useCashBasisBI();` — appel **sans arguments** → `useCashBasisBI.ts:24-25` applique les dates codées en dur **`2026-08-01` → `2026-08-31`** et `HTG`, indépendamment de la période, branche, département ou devise sélectionnés par l'utilisateur !
   - Ligne 40 : `const accrualRev = metrics?.kpis?.totalRevenue || cashVm.executive.totalCashIn * 1.15;` — si le CA réel de la période est `0` (falsy), **un CA fictif égal à `115 %` des encaissements d'août 2026 est inventé**.
   - Ligne 48 : `netResult: accrualRev - (accrualPay + accrualExp)` — **double-comptage de la masse salariale** puisque `accrualExp` (`metrics.kpis.totalExpenses`) inclut déjà `accrualPay` (`AnalyticsEngine.ts:1858, 1864`).
   - Ligne 40-50 : `metrics.kpis` est étiqueté `"Accrual"` dans le tableau de réconciliation **même lorsque PIC est réglé en mode `CASH`** (`accountingBasis === "CASH"`, qui est le mode par défaut !).
   - Lignes 163, 192, 222, 226, 295, 296, 331, 332 : devise `"HTG"` codée en dur.
3. **Scores synthétiques hardcodés (`selectors/index.ts`) :**
   - Lignes `402, 432, 700, 728` : remplace un score manquant ou nul par `b.efficiencyScore || 80` et `s.productivityIndex || 85`, présentant des notes artificiellement favorables (`80 %` / `85 %`) sur des unités sans données.
4. **Calcul mort coûteux :** `usePerformanceData.ts:362-364` calcule `cashBasisMetrics` à chaque rendu, destructuré à `PerformanceIntelligenceCenter.tsx:40` mais **jamais utilisé dans le JSX**.

---

## 6. Audit des KPI et formules

Chaque indicateur majeur a été audité selon les **10 critères obligatoires** : *(1) Source de données, (2) Formule exacte, (3) Périmètre temporel, (4) Base comptable CASH vs ACCRUAL, (5) Conversion devise, (6) Filtres branche/département/employé, (7) Traitement valeurs nulles/vides/divisions par zéro, (8) Comparaison période N-1, (9) Cohérence Dashboard vs PIC, (10) Anomalies identifiées*.

### 6.1 Chiffre d'Affaires (CA / Revenue)
1. **Source :** `ledger_transactions` (catégories revenus/ventes, hors statuts annulés/rejetés) + `invoices` (en mode `ACCRUAL`, dédupliquées) dans `AnalyticsEngine.ts:1650-1770`.
2. **Formule :** $\sum \text{NormalizedAmountResolver.resolveToHTG}(tx) + \sum \text{validInvoicesHTG}$ (mode Accrual).
3. **Périmètre temporel :** `[startDate, endDate]` normalisé YYYY-MM-DD (`dateNormalization.ts`).
4. **CASH vs ACCRUAL :** En `CASH`, seuls les encaissements réglés/encaissés (date de règlement) sont comptés ; en `ACCRUAL`, ventes facturées/constatées.
5. **Devise :** Base interne `HTG` via grille FX quotidienne (`CurrencyRateRepository`) ; conversion d'affichage `HTG → USD` par `convertFromHTG`.
6. **Filtres :** `/dashboard` applique une exclusion stricte des docs non tagués (`useBIDataAggregation.ts:246-249`) ; PIC laisse passer les docs sans `branchId` (`selectors/index.ts:91-99`).
7. **Null / 0 :** Retourne `0` (sauf `PICExpertView.tsx:40` qui traite `0` comme *falsy* et substitue `totalCashIn * 1.15` !).
8. **Période N-1 :** Calculée sur `previousRange` dans `/dashboard` ; **cassée dans PIC** car `selectors/index.ts` coupe les transactions avant d'appeler `AnalyticsEngine`.
9. **Cohérence Dashboard vs PIC :** **DIVERGENT** (PIC omet `invoices`, pré-filtre mal `CASH`, laisse fuiter les écritures sans branche, et fabrique `* 1.15` dans le pont).
10. **Anomalies :** `G17A-P0-01`, `G17A-P1-03`, `G17A-P1-04`, `G17A-P1-05`, `G17A-P1-06`.

### 6.2 Dépenses totales & Dépenses opérationnelles (Expenses)
1. **Source :** `ledger_transactions` (sorties/charges hors paie pour `nonPayrollExpenses`) + `payroll_records` / `payroll_cycles` (proratisées + charges sociales si activées).
2. **Formule :** `totalExpenses = nonPayrollGlExpenses + proratedPayrollCost` (`AnalyticsEngine.ts:1858, 1864`) ; `operationalExpenses = nonPayrollGlExpenses`.
3. **Périmètre temporel :** `[startDate, endDate]`.
4. **CASH vs ACCRUAL :** En `CASH`, sorties décaissées ; en `ACCRUAL`, charges constatées + paie proratisée sur chevauchement de cycles.
5. **Devise :** Résolution interne `HTG` → affichage `USD` cassé dans `BICostCenterTab.tsx:101` et hardcodé `HTG` dans `BISimplifiedView` / `PIC*`.
6. **Filtres :** Même divergence d'isolation branche/untagged entre `/dashboard` et PIC.
7. **Null / 0 :** Division par 0 protégée (`totalExpenses > 0 ? ... : 0`), mais mélange d'unités USD/HTG dans `BICostCenterTab`.
8. **Période N-1 :** Présente sur `/dashboard`, tronquée sur PIC.
9. **Cohérence Dashboard vs PIC :** **DIVERGENT** (`payrollCycles = []` dans PIC empêche la proratisation par cycle ; `PICSimplifiedView` présente `totalExpenses` — incluant la paie — sous le libellé `"Dépenses Opérationnelles"` à côté de `totalPayroll`).
10. **Anomalies :** `G17A-P0-01`, `G17A-P1-04`, `G17A-P1-05`, `G17A-P1-06`, `G17A-P2-07`.

### 6.3 Résultat Net (Net Profit / Net Result)
1. **Source :** Dérivé de `revenue` et `expenses` (`AnalyticsEngine.ts:1864-1880`).
2. **Formule canonique :** $\text{Profit} = \text{Revenue} - \text{TotalExpenses}$ (où $\text{TotalExpenses}$ inclut déjà $\text{PayrollCost}$).
3. **Périmètre temporel :** `[startDate, endDate]`.
4. **CASH vs ACCRUAL :** Cohérent dans `AnalyticsEngine` selon le `basis`, mais violé dans `PICExpertView.tsx:48` qui recalcule `accrualRev - (accrualPay + accrualExp)`.
5. **Devise :** `HTG` en interne ; affichage `HTG` forcé en vues simplifiées/PIC.
6. **Filtres :** Hérite des écarts de CA et Dépenses.
7. **Null / 0 / Négatif :** `BISimplifiedView.tsx:111` applique `Math.max(0, netProfit)` sur la barre graphique, **masquant les pertes**.
8. **Période N-1 :** Delta calculé dans `AnalyticsEngine` ; N-1 nul dans PIC (données pré-coupées).
9. **Cohérence Dashboard vs PIC :** **CRITIQUEMENT DIVERGENT** (double-comptage paie dans `PICExpertView.tsx:48`).
10. **Anomalies :** `G17A-P0-01`, `G17A-P2-08`.

### 6.4 Variation de Trésorerie (Net Cash Flow)
1. **Source :** Mouvements de trésorerie effectifs (`ledger_transactions` cash-settled / encaissements & décaissements réels).
2. **Formule :** $\text{NetCashFlow} = \text{CashInflows} - \text{CashOutflows}$ sur `[startDate, endDate]`.
3. **Périmètre temporel :** `[startDate, endDate]`.
4. **CASH vs ACCRUAL :** Distinct du `Net Profit` en mode `ACCRUAL` (validé par `CfoProfitVsCashFlowRemediation.test.ts`). Dans PIC, le pont `PICExpertView` compare un cash figé sur août 2026 (`useCashBasisBI()` sans args) à un accrual de la période courante.
5. **Devise :** `HTG` interne ; `useCashBasisBI` hardcode `HTG`.
6. **Filtres :** `useCashBasisSnapshot.ts:27-29` contient un bug de réinitialisation : passer `overrideFilters.branchId = "ALL"` retombe sur l'ancien `globalFilters.branchId` non-"ALL" !
7. **Null / 0 :** Retourne `0` si aucune écriture.
8. **Période N-1 :** Valide dans `/dashboard`, cassée dans PIC.
9. **Cohérence Dashboard vs PIC :** **DIVERGENT** (dates 2026-08 figées dans `PICExpertView` + bug `overrideFilters.branchId`).
10. **Anomalies :** `G17A-P0-01`, `G17A-P2-04`.

### 6.5 Solde de Caisse / Trésorerie Cumulée (Cash on Hand)
1. **Source :** Cumul des mouvements de trésorerie jusqu'à `endDate` (`<= endDate`, excluant strictement les écritures futures — validé par `ForensicDateFilteringIntegrity.test.ts`).
2. **Formule :** $\sum_{t \le \text{endDate}} (\text{Inflow}_t - \text{Outflow}_t)$ en HTG.
3. **Périmètre temporel :** Cumulatif depuis l'origine jusqu'à `endDate` (nécessite les transactions **antérieures** à `startDate`).
4. **CASH vs ACCRUAL :** Flux cash cumulés.
5. **Devise :** `HTG` interne, convertible USD dans `ExecutiveIntelligenceCenter`, figé `HTG` dans PIC.
6. **Filtres :** Scoping branche/dept ; dans PIC, les transactions antérieures à `startDate` sont **supprimées avant l'appel à `AnalyticsEngine`**, transformant `cashOnHand` en simple flux de la période !
7. **Null / 0 :** `0` si aucun historique.
8. **Période N-1 :** Solde arrêté à `previousRange.endDate` sur `/dashboard` ; `0` sur PIC.
9. **Cohérence Dashboard vs PIC :** **DIVERGENT** (PIC détruit l'historique pré-`startDate`).
10. **Anomalies :** `G17A-P1-05`.

### 6.6 Masse Salariale (Payroll Cost)
1. **Source :** `payroll_records` + `payroll_cycles` + paramètres `businessSettings` (taxes sociales / ONA / CFGDCT).
2. **Formule :** Somme des salaires bruts proratisés sur chevauchement avec `[startDate, endDate]` + taxes employeur si `enableTaxes` actif (`AnalyticsEngine.ts:1780-1860`).
3. **Périmètre temporel :** Proratisation par chevauchement de cycle (Accrual) ou date de paiement effective (Cash).
4. **CASH vs ACCRUAL :** En `CASH`, exige la date de paiement réelle (`paidAt` / cycle payé). PIC ne charge jamais `payroll_cycles` (`[]`), empêchant l'alignement sur les dates de paiement de cycle.
5. **Devise :** `HTG` interne ; affichage `HTG` figé en PIC.
6. **Filtres :** Scope branche/dept/employé ; untagged leak dans PIC.
7. **Null / 0 :** `0` si aucun enregistrement.
8. **Période N-1 :** Valide dans `/dashboard`, cassée dans PIC.
9. **Cohérence Dashboard vs PIC :** **DIVERGENT** (`payrollCycles = []`, `businessSettings` absent dans PIC, double-comptage dans `PICExpertView.tsx:48`).
10. **Anomalies :** `G17A-P0-01`, `G17A-P1-05`.

### 6.7 Effectifs (Headcount / Active Operational Employees)
1. **Source :** Collection `employees`.
2. **Formule :** `/dashboard` filtre via `filterOperationalEmployees(employees)` (excluant comptes techniques/OWNER non opérationnels/inactifs selon politique) ; `AnalyticsEngine` compte les employés actifs opérationnels dans le scope.
3. **Périmètre temporel :** État actif courant / dates d'embauche & départ.
4. **CASH vs ACCRUAL :** Indépendant de la base comptable.
5. **Devise :** N/A (entier).
6. **Filtres :** Scope branche/dept ; untagged leak dans PIC (`selectors/index.ts:185-188`).
7. **Null / 0 :** `0` si vide.
8. **Période N-1 :** Comparaison d'effectifs période précédente.
9. **Cohérence Dashboard vs PIC :** **DIVERGENT** (`selectors/index.ts` omet `filterOperationalEmployees` et passe `contracts: []`).
10. **Anomalies :** `G17A-P1-03`, `G17A-P1-05`.

### 6.8 Présence & Heures Travaillées (Attendance Rate & Worked Hours)
1. **Source :** `attendance_records` / `attendance_logs` + `employee_contracts` (horaires attendus) + `businessSettings` (`standardQuinzaineHours`).
2. **Formule :** $\text{AttendanceRate} = \frac{\sum \text{actualWorkedHours}}{\sum \text{expectedHours}} \times 100$ sur les employés éligibles ayant une configuration horaire complète (`AnalyticsEngine` retourne `null` si `eligibleEmployeesCount === 0`, évitant un faux `0 %`).
3. **Périmètre temporel :** `[startDate, endDate]`.
4. **CASH vs ACCRUAL :** Indépendant.
5. **Devise :** N/A (`%` et heures).
6. **Filtres :** Scope branche/dept/employé ; untagged leak dans PIC.
7. **Null / 0 :** `AnalyticsEngine` gère proprement `null` (pas de division par 0) ; cependant `PerformanceRepository.ts` avale silencieusement les erreurs de lecture `attendance_records`/`attendance_logs` en `[]`.
8. **Période N-1 :** Calculée sur `/dashboard` ; vide dans PIC (pré-coupure date).
9. **Cohérence Dashboard vs PIC :** **DIVERGENT** (`contracts: []` et `businessSettings` absents dans PIC dégradent l'éligibilité et les heures attendues).
10. **Anomalies :** `G17A-P1-05`, `G17A-P2-01`, `G17A-P2-06` (`useBIExport.ts:183` place `attendanceRate` dans la colonne `"Marge de Rentabilité"`).

### 6.9 Turnover (Taux de rotation)
1. **Source :** `employees` (statuts terminés/départs sur la période / effectif moyen).
2. **Formule :** $(\text{DeparturesInPeriod} / \text{AverageHeadcount}) \times 100$ dans `AnalyticsEngine`.
3. **Périmètre temporel :** `[startDate, endDate]`.
4. **CASH vs ACCRUAL :** Indépendant.
5. **Devise :** N/A (`%`).
6. **Filtres :** Scope branche/dept ; `filterOperationalEmployees` omis en PIC.
7. **Null / 0 :** Division par 0 protégée (`0`). Toutefois `BusinessIntelligence.tsx:246` persiste systématiquement `turnoverRate: 0` en dur dans `analytics_snapshots`.
8. **Période N-1 :** Présente sur `/dashboard`.
9. **Cohérence Dashboard vs PIC :** **PARTIELLEMENT DIVERGENT** (base d'effectifs différente).
10. **Anomalies :** `G17A-P2-05`.

### 6.10 Burn Rate & Projections (7j / 15j / 30j)
1. **Source :** Dépenses / sorties moyennes journalières sur la période + `cashOnHand` (`AnalyticsEngine.ts:2860-3050`).
2. **Formule :** $\text{DailyBurn} = \text{PeriodOutflows} / \text{PeriodDays}$ ; projection 7j/15j/30j basée sur flux net moyen journalier.
3. **Périmètre temporel :** Divisé par le nombre de jours de la fenêtre sélectionnée.
4. **CASH vs ACCRUAL :** Sensible au mode choisi ; dans PIC, `7d` = 8 jours et `30d` = 31 jours (`usePerformanceData.ts:23-60`), faussant légèrement le taux journalier.
5. **Devise :** Convertible USD dans `ExecutiveIntelligenceCenter.tsx:103-109`.
6. **Filtres :** Hérite du scope de transactions.
7. **Null / 0 :** Protégé contre `days === 0`.
8. **Période N-1 :** Delta de burn rate calculé sur `/dashboard`, absent sur PIC.
9. **Cohérence Dashboard vs PIC :** **DIVERGENT** (fenêtres de jours différentes + `cashOnHand` tronqué sur PIC).
10. **Anomalies :** `G17A-P1-05`, `G17A-P2-03`.

### 6.11 Marges & Ratios Financiers (Marge nette, Ratio Paie/CA, Efficacité)
1. **Source :** Ratios dérivés de `revenue`, `profit`, `payrollCost`, `expenses` + scores branche/employé.
2. **Formule :** $\text{NetMargin} = (\text{Profit} / \text{Revenue}) \times 100$ ; $\text{PayrollToRevenue} = (\text{Payroll} / \text{Revenue}) \times 100$.
3. **Périmètre temporel :** `[startDate, endDate]`.
4. **CASH vs ACCRUAL :** Dépend des bases CA/Dépenses.
5. **Devise :** Adimensionnel (`%`), **sauf bug `BICostCenterTab.tsx:101`** (numérateur USD / dénominateur HTG).
6. **Filtres :** Phase 7 Labor Economics (`useBIDataAggregation.ts:1326`) ignore tous les filtres de transactions (`ledgerTransactions || filteredTx`).
7. **Null / 0 :** `AnalyticsEngine` protège `revenue === 0` ; **en revanche**, `selectors/index.ts:402, 432, 700, 728` remplace les scores d'efficacité/productivité manquants par **`80` et `85` codés en dur**.
8. **Période N-1 :** Variation en points de pourcentage sur `/dashboard`.
9. **Cohérence Dashboard vs PIC :** **DIVERGENT** (scores factices `80`/`85` en PIC ; bug `BICostCenterTab` et fuite Phase 7 en Dashboard).
10. **Anomalies :** `G17A-P1-06`, `G17A-P1-07`, `G17A-P2-06`, `G17A-P2-07`.

---

## 7. Audit AnalyticsEngine / SSOT

Le principe **Single Source of Truth (SSOT)** prescrit que toutes les vues analytiques dérivent d'un unique pipeline `AnalyticsEngine.generateSnapshot(...)` alimenté par les mêmes collections canoniques et les mêmes filtres.

| Critère SSOT | `/dashboard` (`useBIDataAggregation`) | `/dashboard?tab=performance` (`selectors/index.ts`) | `AnalyticsContext` | Statut |
|---|---|---|---|---|
| Moteur utilisé | `AnalyticsEngine.generateSnapshot` | `AnalyticsEngine.generateSnapshot` | `AnalyticsEngine.generateSnapshot` | PASS (moteur commun) |
| Collections transmises | `tx`, `employees` (opérationnels), `attendance`, `payroll`, `payrollCycles`, `contracts`, `invoices`, `businessSettings` | `tx`, `employees` (bruts), `attendance`, `payroll` — **`invoices: []`, `payrollCycles: []`, `contracts: []`, sans `businessSettings`** | Toutes collections `BusinessContext` | **FAIL** |
| Pré-coupure par date avant Engine | Non (passe les données scopées complètes pour N-1 & `cashOnHand`) | **Oui** (coupe par date avant appel → détruit N-1 & `cashOnHand`) | Non | **FAIL** |
| Scoping docs sans `branchId` | Exclusion stricte (`ANO-BI-02`) | **Inclusion permissive** (`if (txBranch && txBranch !== branchId)`) | Exclusion stricte | **FAIL** |
| Mode comptable `CASH`/`ACCRUAL` | Propagé | **Bug `accountingMode` vs `accountingBasis`** dans `selectFilteredDataSet` | Propagé | **FAIL** |
| Unicité d'exécution | Exécuté **2×** (`AnalyticsContext` + `useBIDataAggregation`) | Exécuté jusqu'à **4×** par changement de filtre | 1× (mais `status` bloqué sur `"syncing"`, `:665-670`) | **FAIL** |
| Source de vérité devise | Split `BusinessContext.selectedCurrency` (`"USD"`) vs `execFilters.currency` (`"HTG"`) | `HTG` hardcodé dans composants | `execFilters.currency` | **FAIL** |
| Isolation du Pont Cash/Accrual | `useCashBasisSnapshot` + `useAccrualBasisSnapshot` (bug reset `"ALL"`) | `useCashBasisBI()` **sans args (`2026-08`) + `* 1.15` + double paie** | N/A | **FAIL (P0)** |

---

## 8. Audit des dates et filtres

### 8.1 Trois magasins de filtres désynchronisés
L'application maintient **trois systèmes de filtres concurrents** non synchronisés :
1. `ExecutiveFilterContext` (`src/domains/analytics/context/ExecutiveFilterContext.tsx`) — utilisé par `BIFiltersHeader`, `BIExecutiveKpis`, `ExecutiveIntelligenceCenter`.
2. `AnalyticsFilterContext` (lu par `useCashBasisSnapshot.ts:27-29` et `useAccrualBasisSnapshot.ts:20-22`).
3. État local `useState` dans `usePerformanceData.ts` — totalement indépendant des deux précédents.

### 8.2 Bugs de dates, fuseaux horaires et presets confirmés
- **Décalage UTC sur `.toISOString().split("T")[0]` :** Présent dans `usePerformanceData.ts:23-60`, `BIFiltersHeader.tsx:243-266`, `BISimplifiedView.tsx:213-236`, `AnalyticsContext.tsx:131-132` et `BusinessIntelligence.tsx:246`. En Haïti (`America/Port-au-Prince`, UTC-5), après 19 h 00 locale, `new Date().toISOString().split("T")[0]` bascule déjà sur le **lendemain** ; en fuseau UTC+ (Europe), `new Date(year, month, 1).toISOString().split("T")[0]` recule au **dernier jour du mois précédent**.
- **Presets de périodes inexacts dans PIC (`usePerformanceData.ts:23-60`) :**
  - `7d` soustrait 7 jours inclusifs → **8 jours** calendaires.
  - `30d` soustrait 30 jours inclusifs → **31 jours** calendaires.
  - `quarter` soustrait 90 jours glissants (et non le trimestre calendaire Q1–Q4).
  - `year` soustrait 365 jours glissants (et non l'année fiscale/calendaire, et inexact sur années bissextiles).
- **Bug de réinitialisation `branchId = "ALL"` (`useCashBasisSnapshot.ts:27-29`, `useAccrualBasisSnapshot.ts:20-22`) :** Lorsque l'utilisateur réinitialise le filtre branche à `"ALL"`, l'expression de repli retombe sur `globalFilters.branchId` si celui-ci contenait une branche précédente, figeant les vues Cash/Accrual sur l'ancienne branche.
- **Dates codées en dur en production (`useCashBasisBI.ts:24-25`) :** `startDate = filters?.startDate || '2026-08-01'`, `endDate = filters?.endDate || '2026-08-31'`, invoqué sans argument par `PICExpertView.tsx:36`.

---

## 9. Audit sécurité RBAC

### 9.1 Matrice des 10 rôles (comparaison inter-couches)

| Rôle | `PermissionService` (`bi` / `performance`) | `RouteGuards` (`PicRoute` / `Dashboard`) | `DashboardShell` (`dashboard` / `performance`) | Composant interne (`BusinessIntelligence:93` / `PIC`) | `firestore.rules` (collections clés) | Verdict cohérence |
|---|---|---|---|---|---|---|
| `SUPER_ADMIN` | `bi: true`, `perf: true` | Autorisé / Autorisé | Autorisé / Non filtré | Autorisé / Non filtré | Bypass total `isSuperAdmin()` | COHÉRENT |
| `OWNER` | `bi: true`, `perf: true` | Autorisé / Autorisé | Autorisé / Non filtré | Autorisé / Non filtré | Plein accès tenant | COHÉRENT |
| `ADMIN` | `bi: true`, `perf: true` | Autorisé / Autorisé | Autorisé / Non filtré | Autorisé / Non filtré | `isTenantAdminOrManager` | COHÉRENT |
| `MANAGER` | `bi: true`, `perf: true` | Autorisé / Autorisé | Autorisé / Non filtré | Autorisé (lock branche sur `/dashboard` **seulement** ; **aucun lock sur PIC**) | Lecture tenant large (`ledger`, `employees`, `payroll`, `attendance` branche) | **FAIL (lock branche manquant en PIC)** |
| `SUPERVISOR` | `bi: false`, **`perf: false`** (`:364`) | **`PicRoute` AUTORISE `SUPERVISOR` !** | `dashboard` refusé / **`performance` NON FILTRÉ !** | `BI` refusé / **`PIC` NON FILTRÉ !** | `attendance` branche, **`analytics_snapshots`/`invoices`/`*_performance_snapshots` OUVERTES** | **FAIL (P1 — contournement RBAC)** |
| `ACCOUNTANT` | **`bi: true`** (`:484`), **`perf: false`** (`:486`) | `Dashboard` OK / **`PicRoute` AUTORISE !** | `dashboard` OK / **`performance` NON FILTRÉ !** | **`BI:93` BLOQUE (« Accès Refusé ») !** / **`PIC` NON FILTRÉ !** | Lecture `ledger`, `payroll`, `employees`, `attendance` | **FAIL (P1 — double contradiction)** |
| `AUDITOR` | **`bi: true`** (`:518`), **`perf: false`** (`:517-520`) | `Dashboard` OK / **`PicRoute` AUTORISE !** | `dashboard` OK / **`performance` NON FILTRÉ !** | **`BI:93` BLOQUE (« Accès Refusé ») !** / **`PIC` NON FILTRÉ !** | Lecture `ledger`, `payroll`, `employees`, `attendance` (lecture seule) | **FAIL (P1 — double contradiction)** |
| `HEAD_TELLER` | `bi: false`, `perf: false` | Refusé sur `PicRoute` | `dashboard` refusé / **`?tab=performance` NON FILTRÉ dans `DashboardShell` !** | `BI` refusé / **`PIC` NON FILTRÉ !** | Peut lire `ledger_transactions`, `analytics_snapshots`, `invoices`, `*_performance_snapshots` ! | **FAIL (P1 — accès direct URL `?tab=performance`)** |
| `TELLER` (`JUNIOR`/`SENIOR`) | `bi: false`, `perf: false` | Refusé sur `PicRoute` | `dashboard` refusé / **`?tab=performance` NON FILTRÉ !** | `BI` refusé / **`PIC` NON FILTRÉ !** | Peut lire `ledger_transactions`, `analytics_snapshots`, `invoices`, `*_performance_snapshots` ! | **FAIL (P1 — accès direct URL + lecture Firestore trop large)** |
| `EMPLOYEE` | `bi: false`, `perf: false` | Redirigé `/workspace` | `dashboard` refusé / **`?tab=performance` NON FILTRÉ si routé sur `DashboardShell` !** | `BI` refusé / **`PIC` NON FILTRÉ !** | `ledger`/`payroll`/`employees` restreints à `self`, MAIS **`analytics_snapshots`, `financial_snapshots`, `invoices`, `*_performance_snapshots` OUVERTES via `isTenantScoped` !** | **FAIL (P1 — fuite de données financières via Firestore rules)** |

### 9.2 Sécurité Backend API (`POST /api/cfo/analyze`, `server.ts:3782-3920`)
- **Points positifs confirmés :** Protégé par `authenticateToken`, détection d'usurpation `userContext.userId !== req.user.uid` (`:3791`), résolution tenant serveur `resolveServerRouteTenant` (`:3803`), blocage cross-tenant (`:3807-3815`), évaluation `AICFOPermissionEngine.evaluate` (`:3832`) et audit `AICFOAuditService.logAudit`.
- **Anomalie sécurité confirmée (`G17A-P1-08`, `server.ts:3883-3893`) :** Lorsque la clé Gemini (`!ai`) est absente, le serveur masque bien les données dans `maskedSnapshot` et `maskedLists` aux lignes `3883-3889`, **mais passe ensuite le `req.body` brut non masqué à `FinancialRatioEngine.calculate(req.body, "Non Activée")` à la ligne `3893`**. De plus, `resolvedUserContext.branchId` (`:3827`) accepte `userContext?.branchId || branch?.id` envoyé par le client sans vérifier contre la branche autorisée du `MANAGER` côté serveur.

---

## 10. Audit multi-tenant

| Contrôle multi-tenant | Fichier & lignes | État | Constat |
|---|---|---|---|
| Isolation `businessId` dans `PerformanceRepository` | `src/repositories/PerformanceRepository.ts:28-107` | PASS (tenant) / **FAIL (branche)** | Toutes les 8 requêtes filtrent par `where("businessId", "==", businessId)` (ou variante tenant), mais aucune ne filtre par `branchId` pour un `MANAGER`. |
| Isolation `businessId` dans `BusinessContext` / `useLedgerTransactions` | `src/contexts/BusinessContext.tsx:461-592` | PASS | Réinitialise l'état au changement de `identity.business.id` et filtre les événements `EventBus` par `event.businessId !== business_id` (`:547`). |
| Isolation `businessId` dans `firestore.rules` | `firestore.rules:177-188` (`isTenantScoped`) | PASS (inter-tenant) / **FAIL (intra-tenant RBAC)** | L'isolation entre deux entreprises distinctes (`tenant A` vs `tenant B`) est correctement vérifiée par `hasTokenOrProfileTenant(b)` ou `isDocBusinessOwner(b)` (sauf `SUPER_ADMIN`). En revanche, l'isolation **intra-tenant par rôle** échoue sur `analytics_snapshots`, `financial_snapshots`, `invoices`, `*_performance_snapshots`, `employee_department_activity` (`isTenantScoped` seul). |
| Isolation inter-branches | `src/domains/performance/selectors/index.ts:91-99, 139-147, 185-188, 244-251` | **FAIL (P1)** | Les documents sans `branchId` ou sans `departmentId` sont inclus dans **toutes** les branches filtrées dans PIC (`if (txBranch && txBranch !== branchId) return false`), créant une fuite et une inflation inter-branches, à l'opposé de `/dashboard` (`useBIDataAggregation.ts:246-249`). |
| Clôture de branche pour `MANAGER` | `useBIUIState.ts:15-38` vs `usePerformanceData.ts` | **FAIL (P1)** | Verrouillé sur `/dashboard`, **non verrouillé sur `/dashboard?tab=performance`** (un `MANAGER` de succursale voit par défaut `ALL` et peut sélectionner d'autres succursales). |
| Cohérence tenant API `/api/cfo/analyze` | `server.ts:3798-3815` | PASS (tenant) / **PARTIAL (branche)** | Rejet `403 FORBIDDEN_TENANT_ACCESS` si mismatch `businessId`, mais `branchId` issu de `req.body` non revalidé côté serveur. |

---

## 11. Audit des requêtes Firestore et API

### 11.1 Inventaire des requêtes critiques

| Source | Collections / Endpoint | Type | Bornage (`limit` / plage dates) | Index `firestore.indexes.json` | Problème identifié |
|---|---|---|---|---|---|
| `PerformanceRepository.fetchRawPerformanceData` (`:28-107`) | `ledger_transactions`, `employees`, `payroll_records`, `attendance_records`, `attendance_logs`, `branches`, `departments`, `analytics_snapshots` | `getDocs` (6 séquentiels + 2 parallèles) | **AUCUN `limit()`, AUCUN `orderBy()`, AUCUN filtre de date, AUCUN filtre branche** | Simple equality `businessId` | Lecture complète de l'historique du tenant à chaque ouverture/refresh de PIC ; duplication de `BusinessContext` ; erreurs avalées en `[]`. |
| `useLedgerTransactions` + `useRealtimeEnterpriseSync` | `ledger_transactions`, `employees`, `payroll_records`, `payroll_cycles`, `attendance_records`, `employee_contracts`, `invoices`, etc. | `onSnapshot` temps réel | Plafonné/scopé tenant | Couvert par `firestore.indexes.json` (550 lignes) | Maintenu actif même lorsque PIC recharge ses propres snapshots via `getDocs`. |
| `CurrencyRateRepository.getRatesForPeriod` | `daily_exchange_rate_grids` | `getDocs` | Borné sur plage de dates | Index composite présent | Appelé **jusqu'à 4 fois en parallèle/redondance** sur `/dashboard` (`AnalyticsContext`, `useBIDataAggregation`, `useCashBasisSnapshot`, `useAccrualBasisSnapshot`) + `getLatestRate`. |
| `BusinessIntelligence.tsx:246` | `analytics_snapshots` | `setDoc` direct depuis UI | Document unique `snapId` | N/A | Écriture directe hors repository ; échoue silencieusement pour les rôles non admin/manager. |
| `useBIAiAdvisor.ts:116-120` | `POST /api/cfo/analyze` | `fetch` HTTP POST | Envoyé jusqu'à 500 emp / 1000 tx / 1000 att / 500 pay | N/A | **Auto-déclenché** sur mount `/dashboard` et chaque changement branche/dept + écriture `forensic_logs` systématique. |

---

## 12. Audit des performances

### 12.1 Empreinte Bundle (mesurée via `npm run build` réel)

| Asset généré (`dist/assets/`) | Taille minifiée | Seuil recommandé | Constat |
|---|---|---|---|
| `index-BA8mGR4m.js` (entrée principale) | **1 852,60 kB** | < 500 kB | **CRITIQUE** — warning Vite `> 1200 kB`, surcharge TTI mobile |
| `ConnectedBusinessIntelligence-C3xj4ixy.js` (`/dashboard`) | **1 012,93 kB** | < 400 kB | **ÉLEVÉ** — embarque tous les sous-onglets BI (`Workforce` 1 799L + `Predictive` 1 028L) sans lazy-splitting par onglet |
| `vendor-firebase-CgJ6Mr8C.js` | **921,22 kB** | — | SDK Firebase complet |
| `vendor-charts-NOq8M7VU.js` | **494,01 kB** | — | Recharts |
| `index-DhWU-Vrm.css` | **303,77 kB** | < 150 kB | Feuille CSS globale lourde |
| `DashboardShell-Cbw1gwDZ.js` | **230,86 kB** | < 200 kB | Modéré |
| `PerformanceIntelligenceCenter-BWb1_5C0.js` | **137,90 kB** | < 250 kB | Acceptable (mais charge 8 collections brutes à l'exécution) |

### 12.2 Goulots d'étranglement CPU / Réseau à l'exécution
1. **Recalculs multiples d'`AnalyticsEngine.generateSnapshot` :**
   - Sur `/dashboard` : exécuté **2 fois** (une fois dans `AnalyticsContext`, une fois dans `useBIDataAggregation`).
   - Sur `/dashboard?tab=performance` : exécuté jusqu'à **4 fois** par changement de filtre (`selectSimplifiedMetrics` + `selectExpertMetrics` qui réappelle `selectSimplifiedMetrics` ET relance `generateSnapshot` + `selectCashBasisExpertMetrics` calculé pour rien).
2. **Requêtes FX redondantes :** 4 appels simultanés à `CurrencyRateRepository.getRatesForPeriod` + 1 `getLatestRate` sur `/dashboard`.
3. **Séquentialité `PerformanceRepository.ts` :** 6 requêtes `getDocs` en cascade (`await` successifs) au lieu d'un `Promise.all` borné, multipliant la latence TTFB par 6 sur réseau mobile lent.
4. **Appels AI CFO non sollicités :** `useBIAiAdvisor` envoie des payloads JSON massifs vers `/api/cfo/analyze` dès l'arrivée sur `/dashboard` et à chaque changement de filtre branche/département.
5. **État `syncing` permanent :** `AnalyticsContext.tsx:665-670` ne retourne jamais `"idle"` (`status` reste perpétuellement bloqué sur `"syncing"`), pouvant maintenir des indicateurs de synchronisation actifs.

---

## 13. Audit UX/UI responsive, états, accessibilité et i18n

> **Note de transparence :** L'audit UX/UI ci-dessous repose sur l'inspection statique complète du JSX/Tailwind et des hooks (le rendu navigateur authentifié en production reste `NOT_VERIFIED`).

| Dimension | `/dashboard` | `/dashboard?tab=performance` | Constats précis |
|---|---|---|---|
| **Responsive Desktop / Tablette / Mobile** | Grilles `grid-cols-1 md:grid-cols-2 lg:grid-cols-4`, barres de filtres multi-contrôles denses dans `BIFiltersHeader` | Grilles `grid-cols-1 md:grid-cols-2 lg:grid-cols-4` dans `PICSimplifiedView` / `PICExpertView` ; tableaux larges dans `PICExpertView` | Risque de surcharge horizontale sur mobile (< 390px) dans les barres d'onglets BI (6 onglets) et les tableaux de réconciliation/risques si le conteneur parent ne gère pas `overflow-x-auto` uniformément. |
| **États Loading / Empty / Error / Retry** | Loading présent ; **Error/Retry CASSÉ** (`ConnectedBusinessIntelligence` n'expose pas `ledgerError`/`retryLedgerTransactions`) | Loading présent ; bandeau d'erreur affiché **sans bouton Retry inline** (`PerformanceIntelligenceCenter.tsx:121-126`) + avalement d'erreurs `attendance` | Un incident Firestore se traduit par des KPI silencieux à `0` (Dashboard) ou une absence de reprise explicite (PIC). |
| **Accessibilité (A11y) & Sémantique DOM** | Contrôles filtres riches ; `BIOwnerTelemetryPanel` ajoute du bruit visuel non opérationnel | **`id="kpi-card-payroll"` posé sur la carte Chiffre d'Affaires** (`PICSimplifiedView.tsx:34`) | Collision sémantique DOM, manque d'`aria-live` sur les erreurs de chargement analytique et de libellés explicites sur plusieurs sélecteurs de filtres. |
| **Cohérence i18n (`fr` / `ht` / `en`)** | `BISimplifiedView` omet `en` ; `BIPayrollTab`, `BIBranchDepartmentSection`, `BICostCenterTab` hardcodent le français ; `BIAiReportsTab` mélange chips FR et HT | `PICSimplifiedView` et `PICExpertView` **100 % français en dur** ; `FilterToolbar` partiellement traduit ; `OperationalRiskAuditPanel` contient du franglais/coquilles | Couverture trilingue FR/HT/EN non conforme sur la majorité des composants PIC et plusieurs onglets Dashboard. |
| **Honnêteté visuelle des graphiques & labels** | `BISimplifiedView.tsx:111` écrase les pertes (`Math.max(0, netProfit)`) ; `BIOwnerTelemetryPanel` affiche une télémétrie factice `"OPTIMAL (In-Memory Cache)"` | `PICSimplifiedView` trace `totalExpenses` (incluant la paie) sous le label `"Dépenses Opérationnelles"` à côté de `totalPayroll` ; `PICExpertView` affiche `"Accrual"` même en mode `CASH` | Risque avéré d'interprétation financière erronée par les dirigeants. |

---

## 14. Comparaison des deux vues (`/dashboard` vs `/dashboard?tab=performance`)

### 14.1 Matrice de réconciliation des indicateurs partagés

| Indicateur partagé | `/dashboard` | `/dashboard?tab=performance` | Concordance sur mêmes données ? | Cause principale de divergence |
|---|---|---|---|---|
| **Chiffre d'Affaires (CA)** | `ledger_transactions` + `invoices` (Accrual), strict branch scope | `ledger_transactions` seul (`invoices: []`), untagged leak, `accountingMode` cassé | **NON** | Factures omises + fuite untagged + pré-filtre CASH inactif |
| **Dépenses Totales** | GL hors paie + paie proratisée via `payrollCycles` + `businessSettings` | GL + `payroll_records` sans `payrollCycles` ni `businessSettings` | **NON** | Proratisation cycles et politique taxes absentes en PIC |
| **Résultat Net** | `Revenue - TotalExpenses` | `Revenue - TotalExpenses` en vue simplifiée, mais **`accrualRev - (accrualPay + accrualExp)`** dans le Pont Expert | **NON (P0)** | Double-comptage de la paie + CA fabriqué `* 1.15` en `PICExpertView:40-48` |
| **Solde Caisse (`cashOnHand`)** | Cumul `<= endDate` sur historique complet | Cumul tronqué à `[startDate, endDate]` | **NON** | Pré-coupure date avant `AnalyticsEngine` dans `selectors/index.ts` |
| **Variation Trésorerie (`netCashFlow`)** | `useCashBasisSnapshot` (période sélectionnée, bug reset `"ALL"`) | `useCashBasisBI()` sans args (**figé sur `2026-08-01..2026-08-31`**) dans `PICExpertView` | **NON (P0)** | Période hardcodée août 2026 en `PICExpertView` |
| **Masse Salariale** | `payroll_records` + `payroll_cycles` + taxes tenant | `payroll_records` bruts sans `payroll_cycles` ni `businessSettings` | **NON** | Absence `payrollCycles` & `businessSettings` en PIC |
| **Effectifs & Présence** | `filterOperationalEmployees` + `contracts` + `businessSettings` | Employés bruts + `contracts: []` + erreurs `attendance` avalées | **NON** | Absence `filterOperationalEmployees` et `contracts` en PIC |
| **Deltas N-1 (`previousValue`)** | Calculés sur `previousRange` | Vides / nuls (`0`) | **NON** | Pré-coupure date dans `selectors/index.ts` |
| **Devise `USD`** | Partiellement supportée (cassée dans `BISimplifiedView`, `BICostCenterTab`, `useBIDataAggregation:86`) | **Non supportée** (`HTG` hardcodé partout) | **NON** | Split `selectedCurrency`/`execFilters.currency` + `HTG` hardcodé |

### 14.2 Matrice des scénarios fonctionnels

| Scénario | Comportement attendu | `/dashboard` | `/dashboard?tab=performance` | Statut |
|---|---|---|---|---|
| **S1 — `ACCOUNTANT` ou `AUDITOR` ouvre la vue** | `/dashboard` autorisé (lecture) ; `/dashboard?tab=performance` refusé (selon `PermissionService`) | **Bloqué** (« Accès Refusé » ligne 93) | **Ouvert sans restriction** (pas de gate dans `DashboardShell`/PIC) | **FAIL** |
| **S2 — `MANAGER` de succursale B ouvre la vue** | Verrouillé sur succursale B uniquement, sans écritures sans branche | Verrouillé sur succursale B, untagged exclus | **Ouvre sur `ALL`**, peut consulter toutes les succursales + fuite untagged | **FAIL** |
| **S3 — `EMPLOYEE` ou `TELLER` accède à `/dashboard?tab=performance` ou lit `analytics_snapshots`** | Refus complet UI + Firestore | Bloqué UI, **mais `analytics_snapshots`/`invoices` lisibles en Firestore** | **Aucun gate dans `DashboardShell`/`PIC`** + collections snapshots ouvertes Firestore | **FAIL** |
| **S4 — Période sans vente (`CA = 0`) mais avec encaissements en août 2026** | CA = `0`, Résultat = `-Dépenses` | CA = `0` (perte masquée sur graphe `BISimplifiedView:111`) | **`PICExpertView:40` invente un CA = `115 %` des encaissements d'août 2026** | **FAIL (P0)** |
| **S5 — Bascule devise `HTG` → `USD`** | Tous les KPI, graphes et pourcentages cohérents en USD | `BIExecutiveKpis` bascule, mais `BISimplifiedView` reste `HTG`, `BICostCenterTab` affiche des `%` divisés par ~135 | **Reste entièrement en `HTG`** | **FAIL** |
| **S6 — Bascule `CASH` ↔ `ACCRUAL`** | Recalcul exact Cash vs Accrual sur période sélectionnée | Recalculé (bug reset `branchId="ALL"` sur snapshots Cash/Accrual) | `selectFilteredDataSet` ignore `accountingBasis` (`accountingMode` bug) ; `PICExpertView` compare `2026-08` à la période active | **FAIL** |
| **S7 — Changement de filtre branche puis bascule d'onglet** | Filtres cohérents et pas d'appels IA inutiles | Déclenche automatiquement `POST /api/cfo/analyze` + `ForensicLog` | Réinitialise tous les filtres (`30d / ALL / CASH`) | **FAIL** |
| **S8 — Erreur Firestore / réseau sur `ledger_transactions` ou `attendance`** | Message d'erreur clair + bouton Réessayer | Échec silencieux (`0` affiché), `ledgerError` non transmis | Erreurs `attendance` avalées en `[]` ; bannière erreur sans bouton Retry | **FAIL** |

---

## 15. Résultats des tests et validations techniques

Toutes les commandes ont été exécutées en mode **READ-ONLY** dans `/app/applet` le 16 décembre 2026 :

### 15.1 Suite Vitest ciblée (29 fichiers exécutés)
Commande : `npx vitest run` sur 29 suites couvrant BI, PIC, `AnalyticsEngine`, SSOT, filtres, dates, devises, Cash/Accrual, `PermissionService` et sécurité.

| Métrique | Résultat | Détail |
|---|---|---|
| Fichiers de test | **28 passed \| 1 skipped (29)** | `Gate14BFirestoreRulesRbacMatrix.test.ts` skippé automatiquement (`FIRESTORE_EMULATOR_HOST` absent du conteneur) |
| Cas de test | **278 passed \| 9 skipped (287)** | 0 échec sur les 278 tests unitaires exécutés |
| Durée totale | `48.92s` | — |

> **Analyse critique de la couverture de tests :** Bien que les 278 tests existants passent, **aucun test existant ne couvre** : (1) le rendu réel de `PICExpertView` avec `totalRevenue === 0` et l'appel sans args de `useCashBasisBI()`, (2) le verrouillage branche `MANAGER` dans `usePerformanceData`, (3) l'accès `ACCOUNTANT`/`AUDITOR` à `BusinessIntelligence.tsx:93`, (4) l'accès `?tab=performance` dans `DashboardShell` pour un `TELLER`/`SUPERVISOR`, (5) la division USD/HTG dans `BICostCenterTab.tsx:101`, (6) la fuite des docs sans `branchId` dans `selectors/index.ts`, (7) la fuite de filtres Phase 7 dans `useBIDataAggregation.ts:1326`.

### 15.2 TypeScript (`npx tsc --noEmit`)
- **Statut :** **`FAIL`** (code de sortie `2`)
- **Erreur exacte relevée :**
  `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts(204,61): error TS2345: Argument of type '{ service_url: string; }' is not assignable to parameter of type 'CallMetadataOptions'. Property 'method_name' is missing in type '{ service_url: string; }' but required in type 'CallMetadataOptions'.`

### 15.3 Build Production (`npm run build`)
- **Statut :** **`PASS` avec avertissements** (`31.87s` Vite + `246ms` `dist/server.cjs` + `234ms` `api/_server.cjs`)
- **Avertissements relevés :**
  - Chunks dépassant `1 200 kB` (`index-BA8mGR4m.js` = `1 852,60 kB` ; `ConnectedBusinessIntelligence` = `1 012,93 kB`).
  - Imports mixtes statiques/dynamiques empêchant le code-splitting (`FeatureResolver.ts`, `AttendanceRepository.ts`, `SubscriptionPlanRepository.ts`, `repositories/index.ts`).

### 15.4 Hygiène Git (`git diff --check`)
- **Statut :** **`NOT_VERIFIED`** (dossier `.git` absent dans `/app/applet`).

---

## 16. Anomalies classées P0–P3

### P0 — Critique (Intégrité financière corrompue)

#### `G17A-P0-01` — Fabrication de CA (+15 %), période figée août 2026 et double-comptage de la paie dans le Pont de Réconciliation PIC
- **Gravité :** `P0`
- **Route :** `/dashboard?tab=performance` (Vue Expert)
- **Fichier & lignes :** `src/components/performance/PICExpertView.tsx:36, 40, 48` ; `src/domains/cash/hooks/useCashBasisBI.ts:24-25`
- **Cause racine :** `PICExpertView` appelle `useCashBasisBI()` sans arguments (qui applique par défaut `startDate='2026-08-01'`, `endDate='2026-08-31'`, `currency='HTG'`), remplace un `totalRevenue` égal à `0` par `cashVm.executive.totalCashIn * 1.15`, calcule `netResult = accrualRev - (accrualPay + accrualExp)` alors que `accrualExp` (`totalExpenses`) inclut déjà la paie (`AnalyticsEngine.ts:1858, 1864`), et présente `metrics.kpis` comme « Accrual » même lorsque PIC est en mode `CASH`.
- **Impact :** **Financier critique** — affichage de chiffres de CA inventés, de bénéfices faux (double soustraction salariale) et de comparaison contre un mois d'août 2026 figé.
- **Preuve :** Inspection directe de `PICExpertView.tsx:36-50`, `useCashBasisBI.ts:24-25`, `AnalyticsEngine.ts:1858, 1864`.
- **Correction recommandée :** Supprimer totalement le multiplicateur `* 1.15` et les dates par défaut `2026-08-*` ; transmettre explicitement les filtres actifs (période, branche, département, devise) à `useCashBasisSnapshot` et `useAccrualBasisSnapshot` (ou un hook SSOT unique) ; utiliser `operationalExpenses` (hors paie) + `payrollCost` ou `snapshot.profit.currentValue` directement.
- **Test de non-régression requis :** Test unitaire vérifiant que pour `totalRevenue = 0`, `payroll = 100 000`, `nonPayrollExpenses = 50 000`, le Pont affiche `accrualRev = 0`, `netResult = -150 000` (jamais `-250 000` ni `+15 %`), et respecte strictement la plage de dates sélectionnée.

---

### P1 — Haute (Sécurité RBAC, Isolation, Fiabilité SSOT & Devises)

#### `G17A-P1-01` — Contradiction RBAC : `ACCOUNTANT` et `AUDITOR` bloqués sur `/dashboard`, onglet `performance` sans garde dans `DashboardShell`/`PIC`
- **Gravité :** `P1`
- **Route :** `/dashboard` et `/dashboard?tab=performance`
- **Fichier & lignes :** `src/components/BusinessIntelligence.tsx:93` ; `src/components/DashboardShell.tsx:260-266` ; `src/pages/PerformanceIntelligenceCenter.tsx` ; `src/navigation/RouteGuards.tsx` (`PicRoute`) ; `src/services/PermissionService.ts:364, 484-486, 517-520, 1271-1273`
- **Cause racine :** `BusinessIntelligence.tsx:93` duplique un check de rôle hardcodé excluant `ACCOUNTANT` et `AUDITOR` ; à l'inverse, `DashboardShell` et `PerformanceIntelligenceCenter` n'appliquent aucun garde `PermissionService` sur `tab=performance`, et `PicRoute` autorise `SUPERVISOR`/`ACCOUNTANT`/`AUDITOR` contrairement à `PermissionService`.
- **Impact :** **Sécurité & Métier** — déni de service pour `ACCOUNTANT`/`AUDITOR` sur `/dashboard`, et accès non autorisé à `/dashboard?tab=performance` pour `SUPERVISOR`, `ACCOUNTANT`, `AUDITOR`, `HEAD_TELLER`, `TELLER`, `EMPLOYEE` via URL directe.
- **Preuve :** Comparaison croisée des 5 fichiers listés ci-dessus.
- **Correction recommandée :** Unifier l'autorisation sur `PermissionService` comme unique source de vérité dans `RouteGuards`, `DashboardShell` (`tab=performance` gardé par `PermissionService.canModule("performance")` / permission dédiée) et à l'intérieur des deux composants.
- **Test de non-régression requis :** Matrice de tests RBAC sur les 10 rôles vérifiant accès `/dashboard` et `/dashboard?tab=performance` cohérent entre `PermissionService`, `RouteGuards`, `DashboardShell` et composants.

#### `G17A-P1-02` — Règles Firestore trop permissives sur les collections analytiques, snapshots financiers et factures (`isTenantScoped` seul)
- **Gravité :** `P1`
- **Route :** Transversal (`/dashboard`, `/dashboard?tab=performance`, accès client SDK)
- **Fichier & lignes :** `firestore.rules:1581-1587` (`financial_snapshots`), `:1680-1685` (`analytics_snapshots`), `:2389-2433` (`employee_department_activity`, `*_performance_snapshots`), `:2554-2583` (`invoices`)
- **Cause racine :** Les règles `allow get, list` utilisent uniquement `isTenantScoped(getBusinessId(resource.data))` sans restriction de rôle.
- **Impact :** **Sécurité (confidentialité financière)** — un `EMPLOYEE` ou `TELLER` authentifié dans le tenant peut lire les snapshots financiers globaux, les performances de tous les employés/branches et toutes les factures du tenant via le SDK Firestore.
- **Preuve :** Lecture directe de `firestore.rules:1581-1583, 1680-1682, 2389-2431, 2554-2562`.
- **Correction recommandée :** Restreindre `get`/`list` sur ces collections aux rôles analytiques/finance/direction (`isTenantPayrollOrHrReader` / `isTenantFinanceOrManager` / `isTenantAuditor` selon le périmètre métier) et bloquer les écritures directes non autorisées.
- **Test de non-régression requis :** Tests Firestore Rules Emulator (`Gate14BFirestoreRulesRbacMatrix.test.ts` étendu) vérifiant le refus `PERMISSION_DENIED` pour `EMPLOYEE`/`TELLER` sur ces collections.

#### `G17A-P1-03` — Absence de verrouillage branche pour `MANAGER`/`SUPERVISOR` et fuite inter-branches des documents non tagués dans PIC
- **Gravité :** `P1`
- **Route :** `/dashboard?tab=performance`
- **Fichier & lignes :** `src/hooks/usePerformanceData.ts` (init `branchId: "ALL"`) ; `src/domains/performance/selectors/index.ts:91-99, 139-147, 185-188, 244-251`
- **Cause racine :** `usePerformanceData` n'impose aucun verrou de branche basé sur le rôle, et les sélecteurs utilisent `if (txBranch && txBranch !== branchId) return false`, laissant passer tout document sans `branchId`/`departmentId`.
- **Impact :** **Isolation & Exactitude** — un `MANAGER` de succursale consulte les KPI consolidés de toute l'entreprise et des autres succursales ; les mouvements non tagués gonflent artificiellement chaque succursale filtrée.
- **Preuve :** Comparaison `useBIUIState.ts:15-38` + `useBIDataAggregation.ts:246-249` vs `usePerformanceData.ts` + `selectors/index.ts:91-251`.
- **Correction recommandée :** Appliquer le même verrouillage branche par rôle que `/dashboard` (et le filtrage `where("branchId", "==", ...)` côté requête si applicable) et exclure strictement les documents sans `branchId`/`departmentId` lorsqu'un filtre de branche/département est actif (règle `ANO-BI-02`).
- **Test de non-régression requis :** Test unitaire vérifiant qu'un `MANAGER` assigné à `BR-1` ne peut pas basculer sur `ALL`/`BR-2`, et qu'une transaction sans `branchId` n'apparaît pas sous `BR-1`.

#### `G17A-P1-04` — Pré-filtrage `CASH` inactif dans PIC (`accountingMode` au lieu de `accountingBasis`)
- **Gravité :** `P1`
- **Route :** `/dashboard?tab=performance`
- **Fichier & lignes :** `src/domains/performance/selectors/index.ts:101, 149`
- **Cause racine :** Le code teste `(filters as any).accountingMode === "CASH"` alors que le champ de `PerformanceFilterState` est `filters.accountingBasis`.
- **Impact :** **Intégrité financière** — `isCashBasis` vaut toujours `false` dans `selectFilteredDataSet`, contaminant le mode `CASH` avec des écritures non réglées ou hors logique cash.
- **Preuve :** Lecture directe de `src/domains/performance/selectors/index.ts:101, 149` et `src/domains/performance/types.ts`.
- **Correction recommandée :** Remplacer par `filters.accountingBasis === "CASH"` sans cast `as any`, et déléguer la filtration Cash/Accrual à un seul adaptateur partagé avec `AnalyticsEngine`.
- **Test de non-régression requis :** Test unitaire vérifiant la séparation stricte entre écritures `ACCRUAL` impayées et `CASH` réglées dans `selectFilteredDataSet`.

#### `G17A-P1-05` — Rupture SSOT dans PIC : collections manquantes (`invoices`, `payrollCycles`, `contracts`), `businessSettings` omis et pré-coupure par date
- **Gravité :** `P1`
- **Route :** `/dashboard?tab=performance`
- **Fichier & lignes :** `src/repositories/PerformanceRepository.ts:28-107` ; `src/domains/performance/selectors/index.ts:257-272, 357-373`
- **Cause racine :** PIC passe `invoices: []`, `payrollCycles: []`, `contracts: []`, omet `businessSettings` et `filterOperationalEmployees`, et passe des tableaux pré-tronqués à `[startDate, endDate]` à `AnalyticsEngine.generateSnapshot`.
- **Impact :** **Incohérence financière majeure** — `/dashboard` et `/dashboard?tab=performance` affichent des chiffres divergents sur le CA, les dépenses, la paie, les effectifs, la présence, le `cashOnHand` cumulé et les variations `N-1`.
- **Preuve :** Comparaison directe `useBIDataAggregation.ts:568-570` vs `selectors/index.ts:257-272, 357-373`.
- **Correction recommandée :** Alimenter PIC depuis le même jeu de données scopées non tronquées (ou un service/hook SSOT unifié incluant `invoices`, `payrollCycles`, `contracts`, `businessSettings`, `filterOperationalEmployees`) afin que `AnalyticsEngine.generateSnapshot` produise des KPI strictement identiques à filtres égaux.
- **Test de non-régression requis :** Test d'équivalence SSOT Dashboard == PIC sur jeu de données golden avec factures, cycles de paie, contrats, historique pré-`startDate` et période `N-1`.

#### `G17A-P1-06` — Désynchronisation multi-devises généralisée & erreur de pourcentage ~135× dans `BICostCenterTab`
- **Gravité :** `P1`
- **Route :** `/dashboard` et `/dashboard?tab=performance`
- **Fichier & lignes :** `src/contexts/BusinessContext.tsx:216` ; `src/components/bi/hooks/useBIDataAggregation.ts:86, 1296` ; `src/components/bi/components/BIExecutiveKpis.tsx:64` ; `src/components/bi/components/BICostCenterTab.tsx:101` ; `src/components/bi/components/BISimplifiedView.tsx:296, 318, 340, 422, 426, 473-477, 511-512` ; `src/components/performance/PICSimplifiedView.tsx:46, 113, 136` ; `src/components/performance/PICExpertView.tsx:163, 192, 222, 226, 295-296, 331-332`
- **Cause racine :** `BusinessContext.selectedCurrency` est initialisé à `"USD"` et jamais modifié (`setSelectedCurrency` inutilisé) tandis que le sélecteur UI modifie `execFilters.currency` (défaut `"HTG"`). `BICostCenterTab:101` divise une dépense convertie en USD par `totalExpenses` resté en HTG. Les vues simplifiées et PIC codent `"HTG"` en dur.
- **Impact :** **Exactitude financière** — pourcentages de centres de coûts faux d'un facteur ~135× en USD ; incohérence d'affichage devise entre sous-composants d'une même page.
- **Preuve :** Grep `setSelectedCurrency` + inspection ligne à ligne des 7 fichiers.
- **Correction recommandée :** Désigner `ExecutiveFilterContext.currency` (synchronisé avec `BusinessContext`) comme unique source de devise d'affichage ; convertir toutes les valeurs dans une même unité avant tout ratio ; supprimer tout `"HTG"` codé en dur dans les formatters UI.
- **Test de non-régression requis :** Test unitaire sur bascule `HTG ↔ USD` vérifiant que la somme des pourcentages `BICostCenterTab` vaut `100 %` dans les deux devises et qu'aucun libellé `HTG` ne subsiste en mode `USD`.

#### `G17A-P1-07` — Phase 7 Labor Economics contourne tous les filtres actifs sur `/dashboard`
- **Gravité :** `P1`
- **Route :** `/dashboard` (onglet Workforce / Labor Economics)
- **Fichier & lignes :** `src/components/bi/hooks/useBIDataAggregation.ts:1326`
- **Cause racine :** L'expression `transactions: ledgerTransactions || filteredTx || []` évalue toujours `ledgerTransactions` (tableau toujours *truthy*, même vide), ignorant `filteredTx`.
- **Impact :** **Exactitude analytique & fuite de scope branche** — les ratios de productivité/rentabilité du travail agrègent les transactions de toute l'entreprise même lorsqu'un `MANAGER` ou `OWNER` filtre sur une branche ou un département précis.
- **Preuve :** Lecture directe de `useBIDataAggregation.ts:1326`.
- **Correction recommandée :** Passer exclusivement `filteredTx` (filtré sur branche, département, employé, date et base comptable).
- **Test de non-régression requis :** Test unitaire vérifiant que Phase 7 change exactement selon le filtre `branchId` / `departmentId`.

#### `G17A-P1-08` — Contournement de `AICFODataMasking` en mode fallback heuristique sur `POST /api/cfo/analyze`
- **Gravité :** `P1`
- **Route :** API utilisée par `/dashboard` (`useBIAiAdvisor`)
- **Fichier & lignes :** `server.ts:3883-3893` (et `:3827` pour `branchId` client)
- **Cause racine :** Les lignes `3883-3889` calculent `maskedSnapshot` et `maskedLists`, mais la ligne `3893` passe le `req.body` brut non masqué à `FinancialRatioEngine.calculate(req.body, "Non Activée")` lorsque `!ai`.
- **Impact :** **Sécurité (fuite de données sensibles en mode dégradé)** — si Gemini n'est pas configuré, le fallback heuristique calcule sur des salaires/écritures non masqués pour un utilisateur autorisé à portée restreinte.
- **Preuve :** Lecture directe de `server.ts:3882-3910`.
- **Correction recommandée :** Passer `{ ...req.body, snapshot: maskedSnapshot, ...maskedLists }` à `FinancialRatioEngine.calculate` et valider `branchId` côté serveur à partir du profil authentifié.
- **Test de non-régression requis :** Test API vérifiant que les champs masqués ne réapparaissent jamais dans la réponse heuristique lorsque `ai` est absent.

---

### P2 — Moyenne (Performance, Robustesse, Dates, Exports, Qualité)

#### `G17A-P2-01` — 8 requêtes Firestore non bornées, séquentielles et avalement silencieux des erreurs dans `PerformanceRepository.ts`
- **Gravité :** `P2` | **Route :** `/dashboard?tab=performance` | **Fichier :** `src/repositories/PerformanceRepository.ts:28-107`
- **Cause racine :** `getDocs` sans `limit()`, sans `orderBy()`, sans borne temporelle, 6 `await` séquentiels, et `.catch(() => ({ docs: [] }))` sur `attendance_records`, `attendance_logs`, `analytics_snapshots`.
- **Impact :** Latence élevée, surconsommation de lectures Firestore (facturation), masquage silencieux des pannes de présence.
- **Correction :** Réutiliser les collections déjà synchronisées ou paginer/borner par plage de dates en `Promise.all` et remonter explicitement les erreurs par collection.
- **Test requis :** Test vérifiant le parallélisme, les bornes de requête et la remontée d'état `partialError`.

#### `G17A-P2-02` — Auto-déclenchement de `POST /api/cfo/analyze` + spam `ForensicLog` au montage et à chaque changement de filtre sur `/dashboard`
- **Gravité :** `P2` | **Route :** `/dashboard` | **Fichier :** `src/components/bi/hooks/useBIAiAdvisor.ts:116-120`
- **Cause racine :** `useEffect` appelle automatiquement `handleGenerateAiReport()` dès que `/dashboard` monte ou que `selectedBranchId`/`selectedDeptId` change, même sans ouvrir l'onglet `ai_reports`.
- **Impact :** Appels API Gemini/serveur coûteux et pollution de la piste d'audit `forensic_logs` (`AUDIT_GRADE`).
- **Correction :** Déclencher uniquement à la demande explicite utilisateur (bouton « Générer l'analyse ») ou à l'ouverture explicite de l'onglet `ai_reports` avec mise en cache par clé de filtre.
- **Test requis :** Test composant vérifiant `0` appel `/api/cfo/analyze` au montage sur `tab="executive"`.

#### `G17A-P2-03` — Bugs de fuseau horaire (`.toISOString().split("T")[0]`) et presets non calendaires (`7d`=8j, `30d`=31j)
- **Gravité :** `P2` | **Route :** `/dashboard` et `/dashboard?tab=performance` | **Fichiers :** `src/hooks/usePerformanceData.ts:23-60`, `src/components/bi/components/BIFiltersHeader.tsx:243-266`, `src/components/bi/components/BISimplifiedView.tsx:213-236`, `src/domains/analytics/context/AnalyticsContext.tsx:131-132`
- **Cause racine :** Conversion UTC via `toISOString()` sur dates locales + soustraction inclusive de `7` / `30` / `90` / `365` jours.
- **Impact :** Décalage d'un jour après 19 h 00 Haïti (UTC-5) ou en fuseaux UTC+ ; moyennes journalières biaisées.
- **Correction :** Utiliser systématiquement le helper local canonique (`formatLocalYYYYMMDD` dans `dateNormalization.ts`) et des presets calendaires exacts (`6` jours avant aujourd'hui pour 7j inclusifs, début de trimestre/année calendaire).
- **Test requis :** Tests unitaires avec horloge figée à `23:30 UTC-5` et `00:30 UTC+2`.

#### `G17A-P2-04` — Bug de réinitialisation `branchId = "ALL"` dans `useCashBasisSnapshot` / `useAccrualBasisSnapshot` et désynchronisation des 3 contextes filtres
- **Gravité :** `P2` | **Route :** `/dashboard` et `/dashboard?tab=performance` | **Fichiers :** `src/hooks/useCashBasisSnapshot.ts:27-29`, `src/hooks/useAccrualBasisSnapshot.ts:20-22`, `src/domains/analytics/context/ExecutiveFilterContext.tsx`, `src/hooks/usePerformanceData.ts`
- **Cause racine :** Logique de fallback `override !== "ALL" ? override : globalFilter` empêchant de revenir à `"ALL"` ; 3 stores de filtres séparés.
- **Impact :** Les snapshots Cash/Accrual restent collés à une ancienne succursale après réinitialisation ; les filtres sont perdus en changeant d'onglet.
- **Correction :** Respecter explicitement `overrideFilters.branchId === "ALL"` et unifier le store de filtres analytiques.
- **Test requis :** Test de cycle `ALL → BR-1 → ALL` confirmant le retour aux totaux consolidés.

#### `G17A-P2-05` — Écriture directe Firestore depuis l'UI avec `turnoverRate: 0` codé en dur
- **Gravité :** `P2` | **Route :** `/dashboard` | **Fichier :** `src/components/BusinessIntelligence.tsx:246`
- **Cause racine :** `setDoc(getDbDoc("analytics_snapshots", snapId), ...)` appelé directement depuis un composant UI avec date UTC et `turnoverRate: 0`.
- **Impact :** Violation architecturale Repository Pattern, corruption de l'indicateur `turnoverRate` dans les snapshots persistés, erreur silencieuse pour `ACCOUNTANT`/`AUDITOR`.
- **Correction :** Déplacer la persistance dans un repository dédié, utiliser `snapshot.turnoverRate` réel et une date locale canonique, et conditionner aux rôles autorisés.
- **Test requis :** Test unitaire vérifiant l'absence d'écriture directe UI et la valeur exacte de `turnoverRate`.

#### `G17A-P2-06` — Corruption des colonnes d'export CSV dans `useBIExport.ts`
- **Gravité :** `P2` | **Route :** `/dashboard` | **Fichier :** `src/components/bi/hooks/useBIExport.ts:183-190`
- **Cause racine :** `bm.attendanceRate` est écrit dans la colonne `"Marge de Rentabilité"`, `bm.efficiencyScore` est dupliqué, et `Role`/`Absences`/`Avances` sont codés en dur (`""`, `0`, `0`).
- **Impact :** Rapports CSV financièrement faux envoyés aux dirigeants/comptables.
- **Correction :** Aligner strictement chaque colonne sur le champ réel du modèle et la devise active.
- **Test requis :** Test snapshot sur les lignes CSV générées avec vérification en-tête ↔ valeur.

#### `G17A-P2-07` — Scores factices codés en dur (`|| 80`, `|| 85`) et graphique `PICSimplifiedView` trompeur (`totalExpenses` incluant la paie)
- **Gravité :** `P2` | **Route :** `/dashboard?tab=performance` | **Fichiers :** `src/domains/performance/selectors/index.ts:402, 432, 700, 728` ; `src/components/performance/PICSimplifiedView.tsx`
- **Cause racine :** Fallback arbitraire `80` / `85` sur les scores nuls/absents ; graphique comparant `totalExpenses` (qui inclut `totalPayroll`) et `totalPayroll` comme deux séries disjointes.
- **Impact :** Fausse perception de bonne performance (`80 %` / `85 %`) sur unités inactives ; mauvaise lecture des charges opérationnelles hors paie.
- **Correction :** Retourner `null` / `"N/D"` si les données manquent ; tracer `operationalExpenses` (hors paie) distinctement de `totalPayroll`.
- **Test requis :** Test vérifiant `efficiencyScore === null` sans activité et `operationalExpenses + totalPayroll === totalExpenses`.

#### `G17A-P2-08` — Pertes financières masquées dans `BISimplifiedView` (`Math.max(0, netProfit)`)
- **Gravité :** `P2` | **Route :** `/dashboard` | **Fichier :** `src/components/bi/components/BISimplifiedView.tsx:111`
- **Cause racine :** Clamping `Math.max(0, netProfit)` sur les données de graphique.
- **Impact :** Une entreprise en déficit apparaît à l'équilibre (`0`) sur le graphique principal.
- **Correction :** Autoriser les barres négatives (couleur rouge/alerte) avec ligne de référence `y = 0`.
- **Test requis :** Test vérifiant que `netProfit = -50000` reste `-50000` dans la série graphique.

#### `G17A-P2-09` — Propagation d'erreur et bouton Retry manquants sur `/dashboard` et PIC
- **Gravité :** `P2` | **Route :** `/dashboard` et `/dashboard?tab=performance` | **Fichiers :** `src/components/ConnectedBusinessIntelligence.tsx:24-34` ; `src/pages/PerformanceIntelligenceCenter.tsx:121-126`
- **Cause racine :** `ledgerError`, `hasError`, `retryLedgerTransactions` ne sont pas transmis à `BusinessIntelligence` ; la bannière d'erreur PIC n'a pas de bouton `onClick={refresh}`.
- **Impact :** Pannes silencieuses affichant `0 HTG` sans moyen de reprise pour l'utilisateur.
- **Correction :** Afficher un état d'erreur explicite avec bouton « Réessayer » connecté à `retryLedgerTransactions` / `refresh`.
- **Test requis :** Test RTL simulant une erreur de chargement et vérifiant l'affichage du bandeau + déclenchement du retry.

#### `G17A-P2-10` — Recalculs redondants (`AnalyticsEngine` ×2 à ×4, FX ×4, `cashBasisMetrics` inutilisé) et `AnalyticsContext.status` bloqué sur `"syncing"`
- **Gravité :** `P2` | **Route :** `/dashboard` et `/dashboard?tab=performance` | **Fichiers :** `src/hooks/usePerformanceData.ts:362-364`, `src/pages/PerformanceIntelligenceCenter.tsx:40`, `src/domains/analytics/context/AnalyticsContext.tsx:665-670`, `src/components/bi/hooks/useBIDataAggregation.ts`
- **Cause racine :** Exécutions parallèles non partagées du même moteur et absence de retour `"idle"` dans `AnalyticsContext`.
- **Impact :** Dégradation de la fluidité UI (notamment mobile/tablette) et lectures FX dupliquées.
- **Correction :** Mutualiser le calcul snapshot et le cache FX par `(businessId, startDate, endDate)` ; supprimer le calcul mort `cashBasisMetrics` ou l'utiliser proprement dans le pont ; corriger la machine d'état `status`.
- **Test requis :** Test vérifiant `1` seul appel `generateSnapshot` et `1` seul appel FX par changement de filtre.

#### `G17A-P2-11` — Échec `npx tsc --noEmit` (erreur TypeScript existante)
- **Gravité :** `P2` | **Route :** Qualité build / CI | **Fichier :** `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts:204:61`
- **Cause racine :** Propriété requise `method_name` absente dans le mock `CallMetadataOptions`.
- **Impact :** Bloque toute gate CI stricte sur `tsc --noEmit`.
- **Correction :** Compléter `method_name` dans le mock de test.
- **Test requis :** `npx tsc --noEmit` retourne code `0`.

#### `G17A-P2-12` — Taille excessive des chunks JS (`index` 1,85 MB, `ConnectedBusinessIntelligence` 1,01 MB)
- **Gravité :** `P2` | **Route :** `/dashboard` | **Fichier :** `vite.config.ts`, `src/components/BusinessIntelligence.tsx`
- **Cause racine :** Sous-onglets massifs (`WorkforceIntelligenceFramework` 1 799 L, `PredictiveIntelligenceCenter` 1 028 L) importés statiquement dans `BusinessIntelligence.tsx` et imports mixtes statiques/dynamiques.
- **Impact :** Temps de chargement initial élevé sur connexions mobiles Haïti (3G/4G).
- **Correction :** Lazy-loader les sous-onglets BI (`React.lazy`) et résoudre les imports mixtes signalés par Vite.
- **Test requis :** Vérifier la réduction du chunk `ConnectedBusinessIntelligence` sous `400 kB` au `npm run build`.

---

### P3 — Faible (UX, i18n, Sémantique DOM, Nettoyage)

| ID | Route | Fichier & lignes | Description & Correction recommandée |
|---|---|---|---|
| `G17A-P3-01` | `/dashboard?tab=performance` | `src/components/performance/PICSimplifiedView.tsx:34` | L'attribut `id="kpi-card-payroll"` est posé sur la carte **Chiffre d'Affaires**. Renommer en `id="kpi-card-revenue"`. |
| `G17A-P3-02` | `/dashboard` | `src/components/bi/components/BIOwnerTelemetryPanel.tsx:20-90` | Panneau de télémétrie factice hardcodé (`"OPTIMAL (In-Memory Cache)"`) en violation des règles Clean UI. Retirer de l'interface utilisateur finale. |
| `G17A-P3-03` | `/dashboard` & PIC | `PICSimplifiedView.tsx`, `PICExpertView.tsx`, `BIPayrollTab.tsx`, `BIBranchDepartmentSection.tsx`, `BICostCenterTab.tsx`, `BISimplifiedView.tsx`, `BIAiReportsTab.tsx` | Libellés français codés en dur, omission de `en` dans `BISimplifiedView`, mélange FR/HT dans `BIAiReportsTab`, coquilles franglais dans `OperationalRiskAuditPanel`. Externaliser vers les dictionnaires `i18n` (`fr`/`ht`/`en`). |
| `G17A-P3-04` | `/dashboard` | `src/domains/analytics/components/PredictiveIntelligenceCenter.tsx:89-94` | Budgets initiaux hardcodés en mémoire (`180k/70k/30k/20k HTG`) non persistés. Charger depuis la configuration tenant ou afficher un état vide configurable. |
| `G17A-P3-05` | `/dashboard` & PIC | `src/components/bi/components/BIFiltersHeader.tsx`, `src/components/performance/FilterToolbar.tsx` | Manque de `aria-label`/`aria-live` sur plusieurs sélecteurs et zones d'état d'erreur ; ergonomie mobile dense à aérer (tiroir de filtres mobile). |
| `G17A-P3-06` | Production | En-tête HTTP `https://finopsht.vercel.app/dashboard` | `access-control-allow-origin: *` présent sur la réponse HTML Vercel ; vérifier la politique CORS globale `vercel.json`. |

---

## 17. Recommandations priorisées (Feuille de route Gate 17B)

1. **Lot 1 — Urgence Financière (P0) :**
   - Éliminer `useCashBasisBI()` sans arguments, les dates `2026-08-*`, le multiplicateur `* 1.15` et le double-comptage salarial dans `PICExpertView.tsx` (`G17A-P0-01`).
2. **Lot 2 — Sécurité RBAC, Firestore Rules & Isolation Branche (P1) :**
   - Harmoniser `PermissionService` ↔ `RouteGuards` ↔ `DashboardShell` ↔ `BusinessIntelligence` ↔ `PerformanceIntelligenceCenter` pour les 10 rôles (`G17A-P1-01`).
   - Durcir `firestore.rules` sur `analytics_snapshots`, `financial_snapshots`, `invoices`, `*_performance_snapshots`, `employee_department_activity` (`G17A-P1-02`).
   - Verrouiller `branchId` pour `MANAGER`/`SUPERVISOR` dans PIC et exclure strictement les docs non tagués (`G17A-P1-03`).
   - Corriger le fallback heuristique de `/api/cfo/analyze` pour utiliser les données masquées (`G17A-P1-08`).
3. **Lot 3 — Unification SSOT, Devises & Filtres (P1) :**
   - Corriger `accountingBasis` dans `selectors/index.ts` (`G17A-P1-04`), injecter `invoices`/`payrollCycles`/`contracts`/`businessSettings`/`filterOperationalEmployees` et supprimer la pré-coupure date avant `AnalyticsEngine` (`G17A-P1-05`).
   - Unifier le sélecteur de devise, corriger la division USD/HTG de `BICostCenterTab:101` et supprimer tous les `"HTG"` hardcodés (`G17A-P1-06`).
   - Corriger `filteredTx` dans Phase 7 (`G17A-P1-07`) et le reset `branchId="ALL"` dans les hooks snapshots (`G17A-P2-04`).
4. **Lot 4 — Fiabilité, Performance & Hygiène (P2/P3) :**
   - Remplacer les 8 requêtes non bornées de `PerformanceRepository` (`G17A-P2-01`), supprimer l'auto-fire AI CFO (`G17A-P2-02`), normaliser les dates locales (`G17A-P2-03`), corriger l'export CSV (`G17A-P2-06`), supprimer les scores factices `80`/`85` et le clamping des pertes (`G17A-P2-07`, `G17A-P2-08`), ajouter Error/Retry (`G17A-P2-09`), réparer `tsc --noEmit` (`G17A-P2-11`), découper les chunks BI (`G17A-P2-12`) et traiter les items P3.

---

## 18. Matrice des preuves

| Type de preuve | Périmètre couvert | Méthode exécutée | Statut | Limites explicites |
|---|---|---|---|---|
| **Audit statique du code source** | Routage, Dashboard (14 fichiers), PIC (9 fichiers), `AnalyticsEngine`, contextes, `PermissionService`, `firestore.rules`, `firestore.indexes.json`, `server.ts` | Lecture directe `view_file` & `grep` sur `/app/applet` | **COMPLET** | Snapshot local sans `.git` (SHA Git local non vérifiable) |
| **Tests automatisés unitaires (Vitest)** | 29 suites ciblées BI / PIC / SSOT / Dates / FX / Cash / RBAC | `npx vitest run ...` | **28/29 PASS** (`278 passed, 9 skipped`) | `Gate14BFirestoreRulesRbacMatrix.test.ts` skippé faute d'émulateur Firestore local |
| **Vérification TypeScript** | Projet complet | `npx tsc --noEmit` | **FAIL** (1 erreur TS2345) | Erreur localisée dans `VercelWifFirebaseAdmin.test.ts:204` |
| **Build de production** | Bundle SPA + bundles serveur CJS | `npm run build` | **PASS** (avec warnings chunks > 1,2 MB) | — |
| **Contrôle Production HTTP** | `https://finopsht.vercel.app/dashboard` | `curl -sSI` | **HTTP/2 200** (`etag` & `content-length: 3352` vérifiés) | Sans session utilisateur authentifiée |
| **Tests navigateur authentifiés (Desktop/Tablette/Mobile)** | Parcours interactif réel en prod | Non disponible dans conteneur | **`NOT_VERIFIED`** | À valider lors de Gate 17B / QA E2E navigateur |

---

## 19. Verdict final

# **`GATE 17A FAILED`**

**Justification factuelle :**
1. Présence d'une anomalie **P0 confirmée** (`G17A-P0-01`) provoquant une **fabrication de chiffre d'affaires (+15 %)**, l'utilisation d'une **période codée en dur (`2026-08-01` → `2026-08-31`)** et un **double-comptage de la masse salariale** dans la vue Expert de `/dashboard?tab=performance`.
2. Présence de **7 anomalies P1 confirmées** affectant le contrôle d'accès RBAC (`ACCOUNTANT`/`AUDITOR` bloqués sur `/dashboard`, onglet `performance` sans gate), la confidentialité Firestore (`analytics_snapshots`, `financial_snapshots`, `invoices`, `*_performance_snapshots` lisibles par tout membre du tenant), l'isolation inter-branches dans PIC, la cohérence SSOT entre les deux vues, la conversion multi-devises (`BICostCenterTab` ~135× faux), le contournement des filtres Phase 7 et le fallback non masqué de `/api/cfo/analyze`.
3. Échec de `npx tsc --noEmit` (code `2`).

Conformément au protocole **Gate 17A (STRICT READ-ONLY)**, **aucun fichier source, test ou configuration n'a été modifié**. Arrêt immédiat (**STOP GATE**) en attente de validation humaine pour engager la remédiation **Gate 17B**.

---

## Annexe — Références exactes (fichiers, fonctions et lignes)

| Fichier | Symbole / Fonction | Lignes clés | Objet |
|---|---|---|---|
| `src/components/performance/PICExpertView.tsx` | `PICExpertView` | `36, 40, 48, 163, 192, 222, 226, 295-296, 331-332` | `useCashBasisBI()` sans args, `* 1.15`, double paie, `"HTG"` dur |
| `src/domains/cash/hooks/useCashBasisBI.ts` | `useCashBasisBI` | `24-25` | Dates par défaut hardcodées `2026-08-01`..`2026-08-31` + `HTG` |
| `src/components/BusinessIntelligence.tsx` | `BusinessIntelligence` | `93, 246, 425` | RBAC hardcodé bloquant `ACCOUNTANT`/`AUDITOR` ; `setDoc` UI direct |
| `src/components/DashboardShell.tsx` | `DashboardShell` | `260-266` | Gate `bi.read` sur `dashboard`, aucun gate sur `performance` |
| `src/navigation/RouteGuards.tsx` | `PicRoute` | Guard roles | Autorise `SUPERVISOR`/`ACCOUNTANT`/`AUDITOR` contre `PermissionService` |
| `src/services/PermissionService.ts` | Matrices rôles | `364, 484-486, 517-520, 1271-1273` | Vérité RBAC (`bi` vs `performance`) |
| `src/pages/PerformanceIntelligenceCenter.tsx` | `PerformanceIntelligenceCenter` | `40, 121-126` | Pas de check RBAC, `cashBasisMetrics` inutilisé, bandeau erreur sans Retry |
| `src/hooks/usePerformanceData.ts` | `usePerformanceData` | `23-60, 285-295, 362-364` | Presets UTC/non calendaires, `branchId="ALL"`, 4 passes Engine |
| `src/repositories/PerformanceRepository.ts` | `fetchRawPerformanceData` | `28-107` | 8 requêtes Firestore non bornées, 6 séquentielles, erreurs avalées |
| `src/domains/performance/selectors/index.ts` | `selectFilteredDataSet`, `selectSimplifiedMetrics`, `selectExpertMetrics` | `91-99, 101, 139-147, 149, 185-188, 244-272, 357-373, 402, 432, 700, 728` | Bug `accountingMode`, fuite untagged, `invoices/payrollCycles/contracts=[]`, pré-coupure date, scores `80`/`85` |
| `src/components/performance/PICSimplifiedView.tsx` | `PICSimplifiedView` | `34, 46, 113, 136` | `id="kpi-card-payroll"` sur CA, `"HTG"` dur, `totalExpenses` vs `totalPayroll` |
| `src/contexts/BusinessContext.tsx` | `BusinessProvider` | `216, 461-593, 729-730` | `selectedCurrency` figé `"USD"`, `setSelectedCurrency` jamais appelé |
| `src/domains/analytics/context/ExecutiveFilterContext.tsx` | `ExecutiveFilterProvider` | `63` | `currency` par défaut `"HTG"` |
| `src/components/bi/hooks/useBIDataAggregation.ts` | `useBIDataAggregation` | `86, 246-249, 568-570, 1296, 1326` | Lit `selectedCurrency` (`"USD"`), Phase 7 `ledgerTransactions \|\| filteredTx` |
| `src/components/bi/components/BIExecutiveKpis.tsx` | `BIExecutiveKpis` | `64` | Lit `execFilters.currency` |
| `src/components/bi/components/BICostCenterTab.tsx` | `BICostCenterTab` | `101` | Division `data.value` (USD) / `totalExpenses` (HTG) |
| `src/components/bi/components/BISimplifiedView.tsx` | `BISimplifiedView` | `111, 213-236, 296, 318, 340, 422, 426, 473-477, 511-512` | `Math.max(0, netProfit)`, dates UTC, `"HTG"` dur, `en` absent |
| `src/components/bi/hooks/useBIAiAdvisor.ts` | `useBIAiAdvisor` | `116-120` | Auto-fire `POST /api/cfo/analyze` + `ForensicLog` |
| `src/components/bi/hooks/useBIExport.ts` | `useBIExport` | `183-190` | Colonnes CSV décalées (`attendanceRate` sous Marge) & valeurs `0` dures |
| `src/components/bi/components/BIOwnerTelemetryPanel.tsx` | `BIOwnerTelemetryPanel` | `20-90` | Télémétrie factice `"OPTIMAL (In-Memory Cache)"` |
| `src/components/ConnectedBusinessIntelligence.tsx` | `ConnectedBusinessIntelligence` | `24-34` | `ledgerError`/`hasError`/`retryLedgerTransactions` non transmis |
| `src/hooks/useCashBasisSnapshot.ts` | `useCashBasisSnapshot` | `27-29` | Bug réinitialisation `overrideFilters.branchId = "ALL"` |
| `src/hooks/useAccrualBasisSnapshot.ts` | `useAccrualBasisSnapshot` | `20-22` | Bug réinitialisation `overrideFilters.branchId = "ALL"` |
| `src/domains/analytics/context/AnalyticsContext.tsx` | `AnalyticsProvider` | `131-132, 665-670` | Dates UTC, `status` bloqué sur `"syncing"` |
| `src/domains/analytics/services/AnalyticsEngine.ts` | `generateSnapshot` | `1650-1980, 2860-3050` | Formules canoniques SSOT (`expenses` inclut `payrollCost`) |
| `src/domains/analytics/components/PredictiveIntelligenceCenter.tsx` | `PredictiveIntelligenceCenter` | `72, 89-94` | `useAnalytics()` au lieu du snapshot BI ; budgets initiaux hardcodés |
| `server.ts` | `POST /api/cfo/analyze` | `3782-3920` | Fallback `FinancialRatioEngine.calculate(req.body)` non masqué (`:3893`) |
| `firestore.rules` | Helpers & Collections | `177-370, 1194-1251, 1360-1376, 1534-1587, 1680-1726, 1799-2046, 2389-2433, 2554-2583` | `isTenantScoped` trop permissif sur snapshots analytiques/financiers & factures |
| `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts` | Test WIF | `204:61` | Erreur TypeScript `TS2345` (`method_name` manquant) |
