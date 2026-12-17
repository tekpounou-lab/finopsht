# FINOPS ERP — GATE 17A.2 : RE-AUDIT STRICT READ-ONLY (DASHBOARD & PERFORMANCE INTELLIGENCE CENTER)

**Date :** 16 décembre 2026  
**Mode :** STRICT READ-ONLY (aucune modification applicative, aucun test modifié, aucune règle Firestore modifiée, aucun commit/push/déploiement)  
**Verdict d'audit :** **`PASS`** (audit complet, matrice 100 % traçable sur code source et tests existants, livrables complets — base de référence prête pour autorisation Gate 17B).

---

## 1. Identité du commit et état du dépôt (Phase 0)

| Paramètre | Valeur vérifiée |
|---|---|
| Chemin du dépôt | `C:/Users/yjanvier/Documents/finopsht/finopsht` (`.git` présent) |
| Branche active | `main` |
| `HEAD` local | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` |
| `origin/main` | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` |
| Synchronisation | `HEAD == origin/main` (exactement le commit de référence exigé) |
| Dernier commit | `93807a4 fix(employee): harden workspace rendering and mobile badge export` |
| Fichiers applicatifs suivis modifiés | **0** (`src/`, `firestore.rules`, `firestore.indexes.json`, `firebase.json`, `server.ts` intacts) |
| Rapports historiques | Intacts, non modifiés, non supprimés |
| Base Firestore (`firebase.json`) | `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` |
| Projet Vercel (`.vercel/project.json`) | `finopsht` (`prj_mQ0Wlw631P9V6ScJ5pBDs8E5hlWr`) |

---

## 2. Périmètre audité et architecture des flux de données

### Routes et composants inspectés
- `/dashboard` → `DashboardShell.tsx` → `ConnectedBusinessIntelligence` → `BusinessIntelligence.tsx` → `useBIDataAggregation.ts`, `BICostCenterTab.tsx`, `BIPayrollTab.tsx`, `ReconciliationBridge.tsx`, `useCashBasisSnapshot.ts`, `useAccrualBasisSnapshot.ts`.
- `/dashboard?tab=performance` → `DashboardShell.tsx:533-535` → `PerformanceIntelligenceCenter.tsx` → `usePerformanceData.ts` → `PerformanceRepository.ts`, `src/domains/performance/selectors/index.ts`, `PICExpertView.tsx`, `src/domains/cash/hooks/useCashBasisBI.ts`, `src/hooks/useCashBasisBI.ts`, `FinancialReconciliationEngine.ts`.
- Sécurité & Backend → `PermissionService.ts`, `firestore.rules`, `server.ts` (`POST /api/cfo/analyze`).

### Flux de données observé (divergences structurelles)
1. **Dashboard (`/dashboard`)** passe par `useBIDataAggregation.ts` (qui applique `resolveScopedBranchId` pour `MANAGER`, un filtrage strict `ANO-BI-02` sur `scopedTx`, et alimente `AnalyticsEngine.generateSnapshot` avec `invoices`, `payrollCycles`, `employeeContracts` issus de `BusinessContext`).
2. **PIC (`/dashboard?tab=performance`)** passe par `usePerformanceData.ts` + `PerformanceRepository.getPerformanceData(businessId)` (qui **n'extrait ni `invoices`, ni `payroll_cycles`, ni `employee_contracts`**), puis par `selectors/index.ts` (filtrage fail-open sur `branchId`/`departmentId`, test erroné sur `accountingMode` au lieu de `accountingBasis`), et enfin `PICExpertView.tsx` appelle un **second hook obsolète** `src/domains/cash/hooks/useCashBasisBI.ts` (dates codées en dur août 2026) et alimente `FinancialReconciliationEngine.reconcile(...)` avec un CA fabriqué `* 1.15` et une masse salariale comptée deux fois.

---

## 3. Synthèse quantitative et réconciliation des sévérités

| Sévérité | Nombre confirmé | Identifiants |
|---|---:|---|
| **P0 (Critique — Intégrité financière)** | **3** | `G17A2-P0-01` à `G17A2-P0-03` |
| **P1 (Élevé — RBAC, Sécurité, Isolation, SSOT, Devises)** | **9** | `G17A2-P1-01` à `G17A2-P1-09` |
| **P2 (Moyen — Fiabilité, États vides, Performance)** | **7** | `G17A2-P2-01` à `G17A2-P2-07` |
| **P3 (Faible — Observabilité, UX, Qualité)** | **3** | `G17A2-P3-01` à `G17A2-P3-03` |
| **Total** | **22** | **100 % confirmés par inspection du code sur `93807a4`** |

> **Réconciliation du décompte :** le présent re-audit ne reprend pas aveuglément d'anciens décomptes non disponibles ; les 3 signaux financiers critiques (fabrication CA `* 1.15`, période figée août 2026, double-comptage paie) sont tous classés **P0** (impact direct sur la véracité comptable), et les **9 P1** couvrent exhaustivement chaque faille RBAC, Firestore Rules, isolation branch, SSOT, multi-devises, propagation Phase 7, fallback `/api/cfo/analyze` et duplication de hooks.

---

## 4. Matrice exhaustive des anomalies

| ID | Sévérité | Module | Fichier / ligne | Constat | Preuve | Impact | Critère de correction |
|---|---|---|---|---|---|---|---|
| `G17A2-P0-01` | **P0** | PIC / Réconciliation | `src/components/performance/PICExpertView.tsx:40` | Majoration artificielle du CA Accrual (`totalCashIn * 1.15`) lorsque `metrics.kpis.totalRevenue` est `0` ou falsy. | `const accrualRev = metrics?.kpis?.totalRevenue \|\| cashVm.executive.totalCashIn * 1.15;` (inspection code) | Fabrication de +15 % de revenus fictifs et de créances clients inexistantes. | Supprimer `* 1.15` ; utiliser `metrics.kpis.totalRevenue` (y compris `0`) ou afficher un état explicite « Données insuffisantes » sans fabrication. |
| `G17A2-P0-02` | **P0** | PIC / Cash Basis | `src/components/performance/PICExpertView.tsx:25,36` & `src/domains/cash/hooks/useCashBasisBI.ts:24-25` | `PICExpertView` appelle `useCashBasisBI()` sans arguments ; le hook code en dur août 2026 (`2026-08-01` à `2026-08-31`) et `'default_business'`. | `useCashBasisBI()` (L36) ; `filters?.startDate \|\| '2026-08-01'` / `'2026-08-31'` (L24-25) (inspection code) | Le Pont de Réconciliation compare des métriques PIC de la période active avec des flux de trésorerie figés sur août 2026. | Unifier sur le hook canonique connecté aux filtres actifs (`startDate`, `endDate`, `branchId`, `departmentId`, `currency`) et supprimer toute date codée en dur. |
| `G17A2-P0-03` | **P0** | PIC / Réconciliation | `src/components/performance/PICExpertView.tsx:41-49` & `src/domains/performance/selectors/index.ts:275-278` | Double-comptage de la masse salariale : `metrics.kpis.totalExpenses` inclut déjà `totalPayroll`, mais `PICExpertView` le passe comme `operatingExpenses` puis soustrait `accrualPay + accrualExp`. | `accrualExp = metrics?.kpis?.totalExpenses \|\| ...` puis `netResult: accrualRev - (accrualPay + accrualExp)` (L42-48) vs `totalExpenses = snap.expenses.currentValue` (L275) | Résultat net Accrual sous-évalué du montant entier de la masse salariale ; écart OPEX faux. | Passer `operatingExpenses = Math.max(0, totalExpenses - totalPayroll)` (ou exposer `nonPayrollExpenses` directement depuis `AnalyticsEngine`) et `netResult = metrics.kpis.netProfit`. |
| `G17A2-P1-01` | **P1** | Sécurité / Firestore | `firestore.rules:967,1581,1597,1680,2354,2401-2433,2604-2651` | Lecture autorisée à tout membre du tenant (`isTenantScoped`) sur 15+ collections analytiques, snapshots financiers et performances employés. | `allow get/list/read: if isTenantScoped(...)` sur `financial_snapshots`, `analytics_snapshots`, `business_snapshots`, `employee_performance_snapshots`, `metric_snapshots`, `financial_metrics`, etc. | Un `EMPLOYEE` peut lire les KPI financiers globaux, les anomalies et les snapshots de performance/présence de ses collègues. | Restreindre la lecture aux rôles financiers/managériaux/audit autorisés (et self-only pour `employee_*_snapshots`) + valider dans Firestore Emulator. |
| `G17A2-P1-02` | **P1** | Sécurité / Firestore | `firestore.rules:990-994,2356-2359,2554-2583` | `AUDITOR` et `EMPLOYEE` peuvent créer/modifier `invoices` (`isTenantScoped`) ; `EMPLOYEE` peut écrire `business_snapshots` (`isNonAuditorTenantMember`). | `allow create, update: if isTenantScoped(...)` (L992, L2563-2578) ; `allow create, update: if isNonAuditorTenantMember(id)` (L2356-2359) | Violation directe des invariants `AUDITOR` lecture seule et `EMPLOYEE` sans écriture financière/snapshot globale. | Restreindre `invoices` create/update à `isTenantFinanceOrManager` (ou rôles facturation hors `AUDITOR`/`EMPLOYEE`) et `business_snapshots` write à `isTenantAdminOrManager`/`isSuperAdmin`. |
| `G17A2-P1-03` | **P1** | RBAC / Routes | `src/components/BusinessIntelligence.tsx:93`, `src/services/PermissionService.ts:221-350,1273`, `src/hooks/usePerformanceData.ts:74` | Contradictions RBAC : `BusinessIntelligence.tsx:93` exclut `ACCOUNTANT`/`AUDITOR` de `isAuthorized` ; `PermissionService.ts:1273` exclut `ACCOUNTANT`/`AUDITOR` de `performance` ; `usePerformanceData.ts:74` n'impose aucun verrouillage `branchId` pour `MANAGER` (défaut `"ALL"`). | `isAuthorized = OWNER \|\| MANAGER \|\| SUPER_ADMIN \|\| ADMIN` (L93) ; `branchId: "ALL"` sans `resolveScopedBranchId` (L74) | Incohérence d'accès entre Dashboard et PIC ; un `MANAGER` peut consulter les données de toutes les succursales dans PIC. | Harmoniser la matrice RBAC canonique (`OWNER`/`MANAGER`/`ACCOUNTANT`/`AUDITOR`/`SUPER_ADMIN`) et appliquer `resolveScopedBranchId` fail-closed dans `usePerformanceData`. |
| `G17A2-P1-04` | **P1** | Isolation Branch / Dept | `src/domains/performance/selectors/index.ts:91-99,139-147,185-188,244-251,344-351` & `src/hooks/useCashBasisBI.ts:63-73` | Filtrage branch/département fail-open : les documents sans `branchId` ou `departmentId` ne sont pas exclus lorsqu'un filtre de succursale/département est actif. | `if (txBranch && txBranch !== branchId) return false;` — retourne `true` si `!txBranch` (idem pour `pBranch`, `attBranch`, `iBranch`). | Fuite de documents non tagués dans toutes les vues filtrées par succursale (y compris pour un `MANAGER` restreint à son agence). | Appliquer un filtrage strict fail-closed (`if (!recordBranch \|\| recordBranch !== branchId) return false;`, aligné sur `ANO-BI-02` dans `useBIDataAggregation.ts:246-268`). |
| `G17A2-P1-05` | **P1** | SSOT / PIC | `src/domains/performance/selectors/index.ts:101,149,368` & `src/repositories/PerformanceRepository.ts:26-130` | `selectFilteredDataSet` lit `(filters as any).accountingMode` au lieu de `filters.accountingBasis` (`isCashBasis` toujours `false`) ; `PerformanceRepository` n'extrait ni `invoices`, ni `payroll_cycles`, ni `employee_contracts` ; `contracts: []` codé en dur à L368. | `const isCashBasis = (filters as any).accountingMode === "CASH";` (L101, L149) ; `contracts: []` (L368) | Rupture SSOT entre Dashboard et PIC : mode CASH non appliqué au filtrage des dates PIC, factures et contrats ignorés. | Lire `filters.accountingBasis \|\| filters.accountingMode`, charger/propager `invoices`, `payrollCycles` et `contracts` depuis le dépôt/contexte SSOT. |
| `G17A2-P1-06` | **P1** | Multi-devises | `src/components/bi/components/BICostCenterTab.tsx:101`, `src/components/BusinessIntelligence.tsx:489`, `src/components/bi/hooks/useBIDataAggregation.ts:1295-1299` | En mode `USD`, `BICostCenterTab` divise `data.value` (converti en USD) par `totalExpenses` (resté en HTG), faussant tous les pourcentages d'un facteur `~135x`. De plus, `phase6dDataset.historicalRevenue` passe `totalRevenue` (HTG) avec `currency: selectedCurrency`. | `((data.value / totalExpenses) * 100)` (L101) alors que `expenseCategoryChartData` est converti (L1116-1125) mais `totalExpenses` reste en HTG ; L1296-1297. | Pourcentages de coûts faux en USD (ex. `0.7%` au lieu de `100%`) et prévisions Phase 6D faussées en USD. | Convertir `totalExpenses` dans `selectedCurrency` (ou calculer le dénominateur sur la somme des catégories converties) et convertir `totalCertifiedIncome` avant de le labelliser en `selectedCurrency`. |
| `G17A2-P1-07` | **P1** | Filtres Phase 7 | `src/components/bi/hooks/useBIDataAggregation.ts:1325` | `Phase7LaborEconomicsEngine.execute` reçoit `transactions: ledgerTransactions \|\| filteredTx \|\| []` : `ledgerTransactions` étant toujours défini, `filteredTx` n'est jamais utilisé. | `transactions: ledgerTransactions \|\| filteredTx \|\| [],` (L1325) | Contournement complet des filtres période, succursale (dont isolation `MANAGER`), département, type et base CASH/ACCRUAL dans Phase 7. | Remplacer par `transactions: filteredTx \|\| []`. |
| `G17A2-P1-08` | **P1** | Sécurité / API CFO | `server.ts:3827,4175-4191` | Le `catch` de `/api/cfo/analyze` retourne `FinancialRatioEngine.calculate(req.body \|\| {}, cleanMessage)` sans filtrage `AICFOResponseFilter`, peut s'exécuter avant l'évaluation RBAC, journalise `biz_demo`/`OWNER` par défaut, et fait confiance à `userContext.branchId` client. | `const fallbackPayload = FinancialRatioEngine.calculate(req.body \|\| {}, cleanMessage);` (L4176) ; `business_id: resolvedUserContext?.businessId \|\| "biz_demo"` (L4178) ; `branchId: userContext?.branchId` (L3827) | Risque de contournement de la politique AI CFO en mode dégradé, fuite de ratios financiers non autorisés et audit pollué (`biz_demo`/`OWNER`). | Bloquer le fallback si `!resolvedUserContext \|\| !evaluation?.allowed`, imposer `req.user!.branchId` pour `MANAGER`, filtrer le fallback via `AICFOResponseFilter`, et marquer explicitement le mode dégradé sans données fictives. |
| `G17A2-P1-09` | **P1** | Architecture / Cash Hooks | `src/domains/cash/hooks/useCashBasisBI.ts` & `src/hooks/useCashBasisBI.ts:57-111` | Deux hooks `useCashBasisBI` concurrents et divergents ; `src/hooks/useCashBasisBI.ts` appelle `setIsLoading`/`setError` directement dans `useMemo` (side-effect de rendu React). | `setIsLoading(true); setError(null); ... setIsLoading(false);` dans `useMemo` (L59-109) ; duplication avec `src/domains/cash/hooks/useCashBasisBI.ts`. | Boucles de re-rendu / comportement instable React et divergence fonctionnelle entre consommateurs. | Supprimer les `setState` dans `useMemo` (retourner `{ viewModel, error }` purement) et unifier vers une seule implémentation canonique. |
| `G17A2-P2-01` | **P2** | Fiabilité / PIC | `src/repositories/PerformanceRepository.ts:62-63` | `.catch(() => ({ docs: [] }))` avale silencieusement les erreurs Firestore sur `attendance_records` et `attendance_logs`. | L62-63 (inspection code) | Confusion entre erreur de permission/réseau et absence réelle de pointages. | Propager ou exposer explicitement les erreurs de lecture sans masquer en tableau vide. |
| `G17A2-P2-02` | **P2** | Multi-devises | `src/components/bi/hooks/useBIDataAggregation.ts:87,102-119` | Taux `usdToHtgRate` initialisé à `135.0` en dur sans drapeau `isRateFallback` ni alerte UI si le taux central est absent ou en échec. | `useState<number>(135.0)` (L87) + `catch` simple `console.warn` (L111-113) | Conversions USD silencieusement basées sur un taux arbitraire si le référentiel est vide ou indisponible. | Exposer l'état du taux (date, source, absent/périmé) et avertir l'utilisateur en UI. |
| `G17A2-P2-03` | **P2** | Données synthétiques | `src/components/bi/hooks/useBIDataAggregation.ts:1149` & `src/domains/performance/selectors/index.ts:402` | Valeurs synthétiques par défaut : `[{ name: "Aucune Dépense", value: 1 }]` et `efficiencyScore: b.efficiencyScore \|\| 80`. | L1149 et L402 (inspection code) | Graphique de dépenses affiche `1` (et `100%`) sur zéro dépense ; score d'efficacité artificiel `80` sur une succursale à `0`. | Retourner `[]` avec état vide UI explicite pour les dépenses ; utiliser `b.efficiencyScore ?? null` sans score synthétique `80`. |
| `G17A2-P2-04` | **P2** | États vides / PIC | `src/domains/performance/selectors/index.ts:293-295` | `isDataAvailable` exclut `scopedInvoices.length`. | `activityRecordsCount = transactions.length + payrollRecords.length + attendanceRecords.length` (L293) | Faux état vide « Aucune donnée » en mode ACCRUAL lorsque seules des factures existent sur la période. | Inclure `scopedInvoices.length` dans `activityRecordsCount`. |
| `G17A2-P2-05` | **P2** | Agrégations / PIC | `src/domains/performance/selectors/index.ts:384,399` | Repli `d.payrollCost ?? d.payroll ?? d.expenses ?? 0` sur les ventilations département et succursale. | L384, L399 (inspection code) | Assimilation possible des dépenses totales à la masse salariale si `payrollCost` est absent. | Supprimer `?? d.expenses` ; utiliser `d.payrollCost ?? d.payroll ?? 0`. |
| `G17A2-P2-06` | **P2** | Filtres / Phase 6D | `src/components/bi/hooks/useBIDataAggregation.ts:1260,1276,1298` | `shifts` non filtrés par succursale/département et `cyclesCount: 2` codé en dur dans `phase6dDataset`. | L1260 (`(shifts \|\| []).map(...)`), L1276, L1298 | Prévisions de capacité RH polluées par d'autres succursales/départements et compteur de cycles artificiel. | Filtrer `shifts` par `selectedBranchId`/`selectedDeptId` (fail-closed) et dériver `cyclesCount` des cycles réels. |
| `G17A2-P2-07` | **P2** | Performance / PIC | `src/domains/performance/selectors/index.ts:326,357` & `src/repositories/PerformanceRepository.ts:28-107` | `selectExpertMetrics` exécute `AnalyticsEngine.generateSnapshot` deux fois par rendu ; `PerformanceRepository` exécute 8 requêtes Firestore séquentielles non bornées. | L326 + L357 ; 8 `await resilientGetDocs(...)` séquentiels | Latence élevée et surconsommation de lectures Firestore sur les tenants volumineux. | Partager le snapshot unique entre simplified/expert et paralléliser (`Promise.all`) avec bornes/filtres serveur lorsque indexés. |
| `G17A2-P3-01` | **P3** | Observabilité | `src/pages/PerformanceIntelligenceCenter.tsx:46-55` & `src/domains/performance/selectors/index.ts:46-53,202-207,314` | Logs `console.info` verbeux sur chaque rendu/calcul contenant les métriques complètes. | `console.info("[PIC] ...")` (L47, L46, L202, L314) | Bruit console et exposition inutile de KPI dans les logs navigateur. | Retirer ou conditionner strictement en mode debug sans dump complet de métriques. |
| `G17A2-P3-02` | **P3** | Réconciliation / UX | `src/domains/cash/reconciliation/FinancialReconciliationEngine.ts:90-103,122-135,154-167` | Synthèse d'éléments génériques (`summary_inv`, `summary_pay`, `summary_exp`) quand aucune liste détaillée n'est fournie, sans marquer qu'il s'agit d'un écart non ventilé. | L90-103, L122-135, L154-167 (inspection code) | Peut être interprété comme une pièce justificative alors qu'il s'agit d'un résiduel agrégé. | Marquer explicitement `isUnallocatedResidual: true` / libellé « Écart agrégé non ventilé ». |
| `G17A2-P3-03` | **P3** | UX / Reprise | `src/pages/PerformanceIntelligenceCenter.tsx:121-126` & `src/hooks/usePerformanceData.ts:285-295` | Bannière d'erreur PIC sans bouton « Réessayer » direct, et repli simultané vers `BusinessContext` masquant l'état d'échec partiel. | L121-126 (`error` affiché sans bouton `refresh`) | Reprise utilisateur moins claire en cas d'échec de chargement Firestore. | Ajouter un bouton explicite « Réessayer » relié à `refresh()` dans la bannière d'erreur. |

---

## 5. Tests et validations exécutés (READ-ONLY)

| Validation | Commande | Résultat | Catégorie de preuve |
|---|---|---|---|
| Vérification TypeScript | `npx tsc --noEmit` | **PASS** (exit `0`, 0 erreur — `VercelWifFirebaseAdmin.test.ts:204` compile sans erreur) | Confirmé par outil automatisé local |
| Tests PIC | `npx vitest run src/tests/unit/PerformanceIntelligenceCenter.test.ts` | **PASS (7/7)** | Confirmé par test automatisé |
| Tests Intégrité PIC | `npx vitest run src/tests/unit/PerformanceIntelligenceDataIntegrity.test.ts` | **PASS (11/11)** | Confirmé par test automatisé |
| Tests Réconciliation Cash | `npx vitest run src/tests/unit/cash/FinancialReconciliation.test.ts` | **PASS (4/4)** | Confirmé par test automatisé |
| Tests Règles Financières P025 | `npx vitest run src/tests/unit/security/P025FirestoreFinancialRules.test.ts` | **PASS (5/5)** | Confirmé par test automatisé |

> **Constat important :** les 27 tests unitaires existants passent tous malgré la présence confirmée des 3 anomalies P0 et 9 anomalies P1 ci-dessus, ce qui démontre des trous de couverture critiques que Gate 17B devra combler.

---

## 6. Éléments non vérifiés (périmètre READ-ONLY)

- **Exécution runtime authentifiée Production** sur `/dashboard` et `/dashboard?tab=performance` : **non vérifié** (aucune session authentifiée Production utilisée).
- **Matrice Firestore Emulator étendue** pour les 15+ collections analytiques/snapshots/invoices (`G17A2-P1-01`, `G17A2-P1-02`) : **non exécutée dans cet audit** (confirmée par inspection statique directe de `firestore.rules` ; l'exécution Emulator est exigée en Gate 17B).

---

## 7. Confirmation stricte d'intégrité

- **Fichiers applicatifs modifiés :** 0
- **Tests / règles Firestore / index modifiés :** 0
- **Commits / push / déploiements :** 0
- **Seuls fichiers créés :** `FINOPS_GATE17A2_DASHBOARD_PERFORMANCE_AUDIT.md` et `FINOPS_GATE17A2_REMEDIATION_BASELINE.md`.
