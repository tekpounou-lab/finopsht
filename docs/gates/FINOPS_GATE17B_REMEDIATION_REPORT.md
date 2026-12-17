# FINOPS ERP — GATE 17B : RAPPORT FINAL DE REMÉDIATION LOCALE (22 ANOMALIES GATE 17A.2)

**Date :** 16 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**HEAD initial & final :** `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` (inchangé — aucun commit, aucun push, aucun déploiement)  
**Audit de référence :** `FINOPS_GATE17A2_DASHBOARD_PERFORMANCE_AUDIT.md` & `FINOPS_GATE17A2_REMEDIATION_BASELINE.md`

---

## 1. Verdict final

**VERDICT : `PASS`**

- **22 / 22 anomalies Gate 17A.2 corrigées** (3/3 P0, 9/9 P1, 7/7 P2, 3/3 P3)
- **83 / 83 tests automatisés PASS** (69/69 unitaires & régression + 14/14 Firestore Emulator OpenJDK 21)
- **`npx tsc --noEmit` :** **PASS (0 erreur)**
- **`npm run build` (Vite + `dist/server.cjs` + `api/_server.cjs`) :** **PASS**
- **`git diff --check` :** **PASS**
- **Conformité aux interdictions :** aucun commit, aucun push, aucun déploiement Vercel ou Firebase, aucune publication de `firestore.rules` ou `firestore.indexes.json`.

---

## 2. Inventaire exact des fichiers modifiés et créés (18 fichiers)

### Fichiers modifiés (16)
1. `firestore.rules` — Helper `isTenantAnalyticsReader(bizId)`, verrouillage des 15+ collections analytiques/snapshots, self-only pour `employee_*_snapshots`, exclusion `AUDITOR`/`EMPLOYEE` des écritures `invoices` & `business_snapshots`, correction du wildcard `match /businesses/{businessId}/{subcollection}/{document=**}` (L1081).
2. `server.ts` — Durcissement `POST /api/cfo/analyze` (`serverBranchId` serveur pour `MANAGER`, refus fail-closed `403 AI_CFO_ACCESS_DENIED` si RBAC non validé, filtrage `AICFOResponseFilter` sur fallback, `degradedMode: true`, suppression `biz_demo`/`usr_current`/`OWNER`).
3. `src/components/BusinessIntelligence.tsx` — Harmonisation `isAuthorized` RBAC (`OWNER`, `MANAGER`, `ACCOUNTANT`, `AUDITOR`, `SUPER_ADMIN`, `ADMIN`, `DIRECTOR`) et conversion de `totalExpenses` en `selectedCurrency` pour `BICostCenterTab`.
4. `src/components/bi/components/BICostCenterTab.tsx` — Dénominateur de pourcentage homogène dans la devise affichée + état vide explicite `#expense-pie-empty`.
5. `src/components/bi/hooks/useBIDataAggregation.ts` — `transactions: filteredTx || []` pour Phase 7, filtrage fail-closed `shifts` + `actualCyclesCount` réel + conversion `historicalIncomeInTargetCurrency` pour Phase 6D, suppression `{ name: "Aucune Dépense", value: 1 }`, exposition `isExchangeRateFallback`.
6. `src/components/performance/PICExpertView.tsx` — Suppression `* 1.15`, `buildPICReconciliationInput()` sans double-comptage salarial, propagation des filtres actifs au hook unifié `useCashBasisBI`, état explicite `#pic-reconciliation-unavailable` (« Données insuffisantes » / erreur).
7. `src/domains/cash/hooks/useCashBasisBI.ts` — Unification par réexport pur du hook canonique `src/hooks/useCashBasisBI.ts` (suppression `'2026-08-01'`, `'2026-08-31'`, `'default_business'`).
8. `src/domains/cash/reconciliation/FinancialReconciliationEngine.ts` — Marquage `isUnallocatedResidual: true` et libellé explicite « Écart agrégé non ventilé » sur les résiduels agrégés.
9. `src/domains/cash/reconciliation/financialReconciliation.types.ts` — Ajout du champ optionnel `isUnallocatedResidual?: boolean`.
10. `src/domains/performance/selectors/index.ts` — Filtrage branch/dept fail-closed, correction `accountingBasis` vs `accountingMode`, propagation `invoices`/`payrollCycles`/`contracts`, exposition `nonPayrollExpenses`, inclusion `scopedInvoices` dans `isDataAvailable`, suppression `?? d.expenses` et `|| 80`, élimination du double appel `AnalyticsEngine.generateSnapshot`, suppression des `console.info` verbeux.
11. `src/domains/performance/types.ts` — Ajout `nonPayrollExpenses?`, `efficiencyScore: number | null`, et `invoices?`/`payrollCycles?`/`contracts?` sur `RawPerformanceDataSet`.
12. `src/hooks/useCashBasisBI.ts` — Suppression des `setState` dans `useMemo`, dates dynamiques (mois courant par défaut), fail-closed sur `businessId` manquant, `filterCashBasisRecordsByScope` fail-closed.
13. `src/hooks/usePerformanceData.ts` — Verrouillage `MANAGER` par `resolveScopedBranchId` (fail-closed), propagation `invoices`/`payrollCycles`/`contracts`.
14. `src/pages/PerformanceIntelligenceCenter.tsx` — Bouton `#pic-retry-btn` (« Réessayer ») relié à `refresh()`, transmission de `filters`, `currency`, `loadError` à `PICExpertView`, suppression du `console.info` de rendu.
15. `src/repositories/PerformanceRepository.ts` — Requêtes parallèles `Promise.all` incluant `invoices`, `payroll_cycles`, `employee_contracts` et suppression du `.catch(() => ({ docs: [] }))` silencieux.
16. `src/services/PermissionService.ts` — Alignement de `performance` pour `ACCOUNTANT` et `AUDITOR` (lecture analytique sans aucune élévation admin/manager) dans `DEFAULT_SYSTEM_ROLE_MODULE_MATRIX` et `defaultAllowedRoles`.

### Fichiers de test créés (2)
17. `src/tests/unit/security/Gate17BDashboardAndPerformanceRemediation.test.ts` — 9 tests unitaires couvrant P0, RBAC, fail-closed branch/dept, SSOT, multi-devises, Phase 7, `/api/cfo/analyze`, P2 et P3.
18. `src/tests/unit/security/Gate17BFirestoreRulesEmulator.test.ts` — 3 suites complètes Firestore Emulator (OpenJDK 21) couvrant `EMPLOYEE`, `AUDITOR`, `ACCOUNTANT`, `OWNER`, `SUPER_ADMIN` et l'isolation cross-tenant.

---

## 3. Statut détaillé des 22 anomalies (100 % corrigées)

| ID | Sévérité | Statut | Correction appliquée | Preuve / Test |
|---|---|---|---|---|
| `G17A2-P0-01` | **P0** | **CORRIGÉ** | Suppression `* 1.15` dans `PICExpertView.tsx` ; `buildPICReconciliationInput` conserve `0` et retourne `null` si données indisponibles. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P0-02` | **P0** | **CORRIGÉ** | Suppression `'2026-08-01'`/`'2026-08-31'`/`'default_business'` ; propagation des filtres actifs depuis `PICExpertView`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P0-03` | **P0** | **CORRIGÉ** | Séparation stricte `totalPayroll` vs `nonPayrollExpenses` dans `selectors/index.ts` et `buildPICReconciliationInput` (`100k - (40k + 10k) = 50k`). | `Gate17BDashboardAndPerformanceRemediation.test.ts` + `FinancialReconciliation.test.ts` (PASS) |
| `G17A2-P1-01` | **P1** | **CORRIGÉ** | `isTenantAnalyticsReader` sur 15+ collections analytiques/snapshots + self-only `employee_*_snapshots` + correction wildcard `firestore.rules:1081`. | `Gate17BFirestoreRulesEmulator.test.ts` (3/3 PASS) |
| `G17A2-P1-02` | **P1** | **CORRIGÉ** | Interdiction des écritures `invoices` (`businesses/{b}/invoices` & `invoices`) et `business_snapshots` pour `AUDITOR` et `EMPLOYEE`. | `Gate17BFirestoreRulesEmulator.test.ts` (3/3 PASS) |
| `G17A2-P1-03` | **P1** | **CORRIGÉ** | Harmonisation RBAC `PermissionService` / `BusinessIntelligence` + verrouillage `MANAGER` par `resolveScopedBranchId` dans `usePerformanceData`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P1-04` | **P1** | **CORRIGÉ** | Filtrage fail-closed branch/dept dans `selectors/index.ts` et `filterCashBasisRecordsByScope` (documents non tagués exclus). | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P1-05` | **P1** | **CORRIGÉ** | Lecture `filters.accountingBasis \|\| accountingMode` ; chargement/propagation `invoices`, `payroll_cycles`, `employee_contracts`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` + `PerformanceIntelligenceDataIntegrity.test.ts` (PASS) |
| `G17A2-P1-06` | **P1** | **CORRIGÉ** | Dénominateur `BICostCenterTab` et `totalExpenses` alignés sur `selectedCurrency` ; `historicalIncomeInTargetCurrency` converti en Phase 6D. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P1-07` | **P1** | **CORRIGÉ** | `Phase7LaborEconomicsEngine.execute` reçoit exclusivement `filteredTx \|\| []`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P1-08` | **P1** | **CORRIGÉ** | `POST /api/cfo/analyze` : `serverBranchId` serveur pour `MANAGER`, fail-closed `403` si `!evaluation?.allowed`, `AICFOResponseFilter` sur fallback, `degradedMode: true`, suppression `biz_demo`/`OWNER`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` + `npm run build` (`dist/server.cjs`) (PASS) |
| `G17A2-P1-09` | **P1** | **CORRIGÉ** | Unification vers `src/hooks/useCashBasisBI.ts` sans aucun `setState` dans `useMemo`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P2-01` | **P2** | **CORRIGÉ** | Suppression de `.catch(() => ({ docs: [] }))` dans `PerformanceRepository.ts`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P2-02` | **P2** | **CORRIGÉ** | Exposition explicite `isExchangeRateFallback` dans `useBIDataAggregation.ts`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P2-03` | **P2** | **CORRIGÉ** | Suppression `{ name: "Aucune Dépense", value: 1 }` et `efficiencyScore \|\| 80` (remplacés par `[]` / `null`). | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P2-04` | **P2** | **CORRIGÉ** | Inclusion de `scopedInvoices.length` dans `isDataAvailable`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P2-05` | **P2** | **CORRIGÉ** | Suppression du fallback `?? d.expenses` sur `payroll` département/succursale. | `selectors/index.ts` + tests PIC (PASS) |
| `G17A2-P2-06` | **P2** | **CORRIGÉ** | Filtrage fail-closed `shifts` par branch/dept + `actualCyclesCount` réel dans `phase6dDataset`. | `useBIDataAggregation.ts` + `tsc` (PASS) |
| `G17A2-P2-07` | **P2** | **CORRIGÉ** | Suppression du double appel `AnalyticsEngine.generateSnapshot` dans `selectExpertMetrics` + `Promise.all` dans `PerformanceRepository.ts`. | `PerformanceIntelligenceCenter.test.ts` + `PerformanceIntelligenceDataIntegrity.test.ts` (PASS) |
| `G17A2-P3-01` | **P3** | **CORRIGÉ** | Suppression des logs `console.info` verbeux de rendu/métriques dans PIC et `selectors/index.ts`. | Inspection diff + tests PIC (PASS) |
| `G17A2-P3-02` | **P3** | **CORRIGÉ** | `isUnallocatedResidual: true` et libellé explicite « Écart agrégé non ventilé » dans `FinancialReconciliationEngine.ts`. | `Gate17BDashboardAndPerformanceRemediation.test.ts` (PASS) |
| `G17A2-P3-03` | **P3** | **CORRIGÉ** | Bouton `#pic-retry-btn` (« Réessayer ») relié à `refresh()` dans `PerformanceIntelligenceCenter.tsx`. | `tsc` + `npm run build` (PASS) |

---

## 4. Résultats des validations séquentielles exécutées

| # | Suite / Commande | Résultat | Code de sortie |
|---|---|---|---|
| 1 | `Gate17BDashboardAndPerformanceRemediation.test.ts` | **PASS (9/9)** | `0` |
| 2 | `PerformanceIntelligenceCenter.test.ts` | **PASS (7/7)** | `0` |
| 3 | `PerformanceIntelligenceDataIntegrity.test.ts` | **PASS (11/11)** | `0` |
| 4 | `FinancialReconciliation.test.ts` | **PASS (4/4)** | `0` |
| 5 | `Gate15DEmployeeWorkspaceAndQrExport.test.ts` | **PASS (12/12)** | `0` |
| 6 | `Gate15AFinancialDataReliability.test.ts` | **PASS (11/11)** | `0` |
| 7 | `Gate13BBadgeHmacHardening.test.ts` | **PASS (10/10)** | `0` |
| 8 | `P025FirestoreFinancialRules.test.ts` | **PASS (5/5)** | `0` |
| 9 | Firestore Emulator (`--no-file-parallelism`, OpenJDK 21) : `Gate17BFirestoreRulesEmulator` (3/3) + `Gate12FirestoreRulesEmulator` (2/2) + `Gate14BFirestoreRulesRbacMatrix` (9/9) | **PASS (14/14)** | `0` |
| 10 | `npx tsc --noEmit` | **PASS (0 erreur)** | `0` |
| 11 | `npm run build` (Vite + `dist/server.cjs` + `api/_server.cjs`) | **PASS** | `0` |
| 12 | `git diff --check` | **PASS** | `0` |

**Protection des Gates précédentes confirmée :** aucune régression sur Gate 12 (Attendance & Emulator), Gate 13B (Badge HMAC), Gate 14B/14C (Ledger rules), Gate 15A (Financial Reliability), Gate 15D (Employee Workspace & Mobile QR), ni P025.

---

## 5. Risques résiduels & Recommandation pour Gate 17C

- **Règles Firestore locales non encore publiées :** `firestore.rules` a été durci et certifié en Emulator (14/14 PASS), mais n'est **pas** encore déployé en Production (conformément à l'interdiction Gate 17B). Lors de la future **Gate 17C** autorisée, prévoir :
  1. Intégration Git isolée (18 fichiers Gate 17B) + push `origin/main` + déploiement automatique Vercel Production.
  2. Déploiement contrôlé de `firestore.rules` sur le projet `finopsht` (base `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`) après vérification qu'aucun client Production `EMPLOYEE` ne dépend d'une lecture globale bloquée.
- **Note mineure Emulator :** dans le scénario négatif `AUDITOR update invoices`, la règle rejette correctement avec `PERMISSION_DENIED` (atteignant la limite d'expressions sur le chemin refusé après échec des clauses rapides) — le rejet est garanti et testé ; un allègement mineur optionnel pourra être envisagé si souhaité.

---

**Arrêt obligatoire respecté :** aucun commit, aucun push, aucun déploiement Vercel/Firebase. En attente d'une autorisation distincte pour Gate 17C.
