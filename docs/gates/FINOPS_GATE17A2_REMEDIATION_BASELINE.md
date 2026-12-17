# FINOPS ERP — GATE 17A.2 : REMEDIATION BASELINE POUR GATE 17B

**Commit de référence :** `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0`  
**Audit source :** `FINOPS_GATE17A2_DASHBOARD_PERFORMANCE_AUDIT.md`  
**Objet :** Transformer les 22 anomalies confirmées (3 P0, 9 P1, 7 P2, 3 P3) en critères de correction vérifiables et tests obligatoires pour la future exécution autorisée de **Gate 17B**. Aucune modification applicative n'est effectuée ici.

---

## Phase 1 — Remédiation P0 (Intégrité financière — bloquante)

| ID | Fichiers cibles | Critère d'acceptation vérifiable | Test obligatoire Gate 17B |
|---|---|---|---|
| `G17A2-P0-01` | `src/components/performance/PICExpertView.tsx` | Zéro multiplicateur arbitraire (`* 1.15`). `accrualRev` utilise strictement `metrics.kpis.totalRevenue` (y compris `0`). Si la source est indisponible, afficher un état explicite « Données insuffisantes ». | Test unitaire vérifiant que `totalRevenue = 0` avec `totalCashIn = 100 000` produit `accrual.revenue === 0` (jamais `115 000`). |
| `G17A2-P0-02` | `src/components/performance/PICExpertView.tsx`, `src/domains/cash/hooks/useCashBasisBI.ts`, `src/hooks/useCashBasisBI.ts` | Zéro date codée en dur (`2026-08-01` / `2026-08-31`). `PICExpertView` passe les filtres actifs (`startDate`, `endDate`, `branchId`, `departmentId`, `currency`) au hook `useCashBasisBI` unifié. | Test vérifiant que changer la période active met immédiatement à jour la période du `CashBasisViewModel` dans `PICExpertView`. |
| `G17A2-P0-03` | `src/components/performance/PICExpertView.tsx`, `src/domains/performance/selectors/index.ts` | `operatingExpenses` représente strictement les charges hors paie (`Math.max(0, totalExpenses - totalPayroll)` ou champ `nonPayrollExpenses` dédié) et `netResult` correspond à `totalRevenue - totalExpenses` (`metrics.kpis.netProfit`). | Test numérique prouvant qu'avec CA `100 000`, Paie `40 000`, OPEX hors paie `10 000`, `personnelCost = 40 000`, `operatingExpenses = 10 000`, `netResult = 50 000` (zéro double-comptage). |

---

## Phase 2 — Remédiation P1 (Sécurité, RBAC & Firestore Rules)

| ID | Fichiers cibles | Critère d'acceptation vérifiable | Test obligatoire Gate 17B |
|---|---|---|---|
| `G17A2-P1-01` | `firestore.rules` | Retirer l'accès global `isTenantScoped()` en lecture sur les collections analytiques/snapshots (`financial_snapshots`, `analytics_snapshots`, `business_snapshots`, `metric_snapshots`, `financial_metrics`, `analytics_anomalies`, `analytics_processed_transactions`, `*_performance_snapshots`, `employee_attendance_snapshots`, `workforce_*`, `labor_economics_metrics`, `shift_labor_efficiency`). Autoriser uniquement les rôles analytics/finance/audit légitimes (+ self-only pour `employee_*_snapshots`). | Suite Firestore Emulator (OpenJDK 21) prouvant `EMPLOYEE` refusé (`PERMISSION_DENIED`) sur les snapshots globaux et collègues, et autorisé uniquement sur ses propres snapshots le cas échéant ; `OWNER`/`ACCOUNTANT`/`AUDITOR` autorisés en lecture selon matrice. |
| `G17A2-P1-02` | `firestore.rules` | Sur `businesses/{b}/invoices` et `invoices/{id}`, interdire `create`/`update` à `AUDITOR` et `EMPLOYEE` (réserver aux rôles finance/facturation/manager autorisés). Sur `business_snapshots/{id}`, restreindre `create`/`update` à `isTenantAdminOrManager` / `isSuperAdmin`. | Suite Firestore Emulator prouvant `AUDITOR` et `EMPLOYEE` refusés en écriture sur `invoices` et `business_snapshots`. |
| `G17A2-P1-03` | `src/components/BusinessIntelligence.tsx`, `src/services/PermissionService.ts`, `src/hooks/usePerformanceData.ts`, `src/pages/PerformanceIntelligenceCenter.tsx` | Aligner la matrice RBAC canonique (`OWNER`, `MASTER_HEAD_TELLER`, `HEAD_TELLER`, `MANAGER`, `ACCOUNTANT`, `AUDITOR`, `SUPER_ADMIN`). Imposer `resolveScopedBranchId` fail-closed pour `MANAGER` dans `usePerformanceData.ts`. | Tests RBAC vérifiant `ACCOUNTANT` ≠ `MANAGER`/`OWNER`, `AUDITOR` lecture seule, `MANAGER` verrouillé à sa succursale sur Dashboard ET PIC, `EMPLOYEE` refusé. |
| `G17A2-P1-04` | `src/domains/performance/selectors/index.ts`, `src/hooks/useCashBasisBI.ts` | Rejet strict fail-closed de tout document sans `branchId` (ou `departmentId`) valide lorsqu'un filtre de succursale (ou département) ≠ `"ALL"` est actif. | Test prouvant que des transactions, paies, présences et factures non taguées (`branchId: undefined`) sont exclues quand `branchId = "branch_A"`. |
| `G17A2-P1-08` | `server.ts` (`/api/cfo/analyze`) | Aucun fallback exécuté si `!resolvedUserContext \|\| !evaluation?.allowed` ; `branchId` forcé depuis `req.user!.branchId` pour `MANAGER` ; fallback `FinancialRatioEngine` filtré par `AICFOResponseFilter.sanitizeResponseText`, marqué explicitement `degradedMode: true`, et audit sans valeurs fictives (`biz_demo`/`OWNER`). | Tests API `/api/cfo/analyze` couvrant refus RBAC en cas d'erreur Gemini, non-contournement `branchId` pour `MANAGER`, et absence de fuite PII/token. |

---

## Phase 3 — Remédiation P1 (SSOT, Multi-devises & Propagation Filtres)

| ID | Fichiers cibles | Critère d'acceptation vérifiable | Test obligatoire Gate 17B |
|---|---|---|---|
| `G17A2-P1-05` | `src/domains/performance/selectors/index.ts`, `src/repositories/PerformanceRepository.ts`, `src/hooks/usePerformanceData.ts` | `isCashBasis` lit `filters.accountingBasis \|\| filters.accountingMode`. `PerformanceRepository` / `usePerformanceData` fournissent `invoices`, `payrollCycles` et `contracts` à `AnalyticsEngine` (suppression de `contracts: []`). | Test prouvant l'égalité des KPI entre Dashboard et PIC sur un même jeu de données (CASH et ACCRUAL) avec factures, cycles de paie et contrats. |
| `G17A2-P1-06` | `src/components/bi/components/BICostCenterTab.tsx`, `src/components/BusinessIntelligence.tsx`, `src/components/bi/hooks/useBIDataAggregation.ts` | En mode `USD`, `BICostCenterTab` calcule les parts (%) sur une base homogène en USD (somme des catégories converties ou `totalExpenses` converti). `phase6dDataset.historicalRevenue.totalCertifiedIncome` est converti dans `selectedCurrency`. | Test multi-devises prouvant qu'une catégorie unique en mode USD affiche `100.0%` (et non `0.7%`) et que les montants HTG/USD ne sont jamais additionnés sans conversion. |
| `G17A2-P1-07` | `src/components/bi/hooks/useBIDataAggregation.ts` | `Phase7LaborEconomicsEngine.execute` reçoit `transactions: filteredTx \|\| []`. | Test vérifiant qu'un filtre `branchId` ou `startDate/endDate` modifie les métriques Phase 7 et exclut les transactions hors périmètre. |
| `G17A2-P1-09` | `src/domains/cash/hooks/useCashBasisBI.ts`, `src/hooks/useCashBasisBI.ts` | Un seul hook `useCashBasisBI` canonique (l'ancien réexporte le canonique) et aucun `setState` à l'intérieur de `useMemo`. | Test unitaire du hook unifié sans avertissement React et avec invalidation correcte au changement de filtres. |

---

## Phase 4 — Remédiation P2 & P3 (Fiabilité, États vides, Performance & UX)

| ID | Fichiers cibles | Critère d'acceptation vérifiable |
|---|---|---|
| `G17A2-P2-01` | `src/repositories/PerformanceRepository.ts` | Ne plus avaler les erreurs Firestore en `{ docs: [] }` ; remonter l'erreur à l'état UI. |
| `G17A2-P2-02` | `src/components/bi/hooks/useBIDataAggregation.ts` | Exposer le statut du taux de change (source, date, alerte si absent/fallback) au lieu d'un `135.0` silencieux. |
| `G17A2-P2-03` | `src/components/bi/hooks/useBIDataAggregation.ts`, `src/domains/performance/selectors/index.ts` | Supprimer `{ name: "Aucune Dépense", value: 1 }` et `efficiencyScore \|\| 80` ; afficher un état vide / `null` explicite. |
| `G17A2-P2-04` | `src/domains/performance/selectors/index.ts` | Inclure `scopedInvoices.length` dans `isDataAvailable`. |
| `G17A2-P2-05` | `src/domains/performance/selectors/index.ts` | Supprimer le fallback `?? d.expenses` sur le champ `payroll` des ventilations. |
| `G17A2-P2-06` | `src/components/bi/hooks/useBIDataAggregation.ts` | Filtrer `shifts` par `selectedBranchId`/`selectedDeptId` (fail-closed) et calculer `cyclesCount` depuis les cycles réels. |
| `G17A2-P2-07` | `src/domains/performance/selectors/index.ts`, `src/repositories/PerformanceRepository.ts` | Éliminer le double appel `AnalyticsEngine.generateSnapshot` dans `selectExpertMetrics` et paralléliser les lectures indépendantes dans `PerformanceRepository`. |
| `G17A2-P3-01` | `src/pages/PerformanceIntelligenceCenter.tsx`, `src/domains/performance/selectors/index.ts` | Nettoyer les `console.info` verbeux en production. |
| `G17A2-P3-02` | `src/domains/cash/reconciliation/FinancialReconciliationEngine.ts` | Distinguer explicitement les écarts agrégés non ventilés des pièces justificatives individuelles. |
| `G17A2-P3-03` | `src/pages/PerformanceIntelligenceCenter.tsx`, `src/hooks/usePerformanceData.ts` | Ajouter un bouton explicite « Réessayer » (`refresh`) dans la bannière d'erreur PIC. |

---

## Rappel des garde-fous pour l'exécution ultérieure de Gate 17B

- Exécution locale uniquement : **aucun commit, aucun push, aucun déploiement Vercel ni Firebase** (ni `firestore.rules` ni `firestore.indexes.json`).
- Exécution séquentielle obligatoire de toutes les suites de tests, Firestore Emulator (OpenJDK 21), `npx tsc --noEmit`, `npm run build` et `git diff --check`.
- Attente d'autorisation explicite du propriétaire avant démarrage de Gate 17B.
