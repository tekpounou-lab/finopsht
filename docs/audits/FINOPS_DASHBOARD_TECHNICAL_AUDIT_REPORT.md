# FINOPS — RAPPORT D'AUDIT TECHNIQUE, FONCTIONNEL ET COMPTABLE DU MODULE DASHBOARD

**Route auditée :** `/dashboard?tab=dashboard`  
**Composant racine :** `src/components/ConnectedBusinessIntelligence.tsx` -> `src/components/BusinessIntelligence.tsx`  
**Périmètre :** Les 6 onglets (`Executive`, `Workforce & Attendance`, `Payroll Analytics`, `Cost Centers & Profitability`, `Reports & AI CFO`, `Predictive Intelligence (V3)`)  
**Statut :** Audit technique complet (pré-correctifs) — Aucune modification de code effectuée lors de cette phase.

---

## 1. Synthèse exécutive

L'architecture du module Dashboard s'appuie sur un moteur analytique centralisé (`AnalyticsEngine.generateSnapshot`) alimenté par `useBIDataAggregation.ts`, ainsi que sur des snapshots spécialisés (`useCashBasisSnapshot` pour la base caisse et `useAccrualBasisSnapshot` pour la base engagement) et un résolveur de devises (`NormalizedAmountResolver`).

Toutefois, l'audit approfondi du code source réel révèle **des défauts critiques (P0)** et **majeurs (P1/P2)** qui compromettent la fiabilité financière, la gouvernance RBAC/succursale et l'honnêteté analytique de plusieurs onglets :

1. **P0 — Fabrication de données historiques et prévisions synthétiques (`PredictiveIntelligenceCenter.tsx:154-216`) :** Lorsqu'aucune tendance historique réelle n'est présente dans `snapshot.historicalTrends`, l'onglet *Predictive Intelligence (V3)* fabrique artificiellement 5 mois d'historique (`currentRevenue * (1 - i * 0.05)`) et ajoute systématiquement 3 mois de prévisions synthétiques (`[1.05, 1.12, 1.20] * seasonMultiplier`), même avec 0 ou < 3 mois d'historique réel.
2. **P0 — Transactions annulées (`REVERSED`) et devises mélangées sans conversion (`PredictiveIntelligenceCenter.tsx:219-231`) :** Le calcul des dépenses réelles dans l'onglet prédictif somme brutalement `transactions.filter(t => t.type === "EXPENSE" || t.type === "PAYROLL")` sans exclure les écritures `REVERSED` ni convertir les montants multi-devises (HTG vs USD).
3. **P0 — Absence de verrouillage de succursale pour le rôle `MANAGER` (`useBIUIState.ts:15-48`, `BusinessIntelligence.tsx:96-135`) :** `useBIUIState` délègue directement à `useExecutiveFilters()` sans verrouiller `selectedBranchId` sur `currentBranch.id` lorsque `currentRole === "MANAGER"`, permettant potentiellement à un manager de succursale de basculer sur `"ALL"` ou une autre succursale.
4. **P0 — Exports CSV/PDF non gardés par RBAC et score de stress codé en dur (`useBIExport.ts:57-90`, `BusinessIntelligence.tsx:192-212`) :** `useBIExport` hardcode `financialStressScore: 100` au lieu de consommer `dataAgg.financialStressScore`, ne reçoit pas `selectedCurrency` pour aligner les libellés/conversions, et exporte `employeeScorecards` / `filteredPayrolls` (salaires individuels) sans contrôle RBAC explicite.
5. **P1 — Bug de précédence d'opérateur sur le nom d'employé (`PayrollEmployeeScorecard.tsx:48`) :** L'expression `p.employeeName || ... || emp?.firstName ? ... : ...` évalue le ternaire après les `||`, pouvant remplacer un `employeeName` valide par une chaîne vide si `emp.firstName`/`lastName` sont absents.
6. **P1 — Vérification visuelle navigateur (`NOT_VERIFIED`) :** Chrome DevTools n'étant pas disponible sur l'hôte (`DevToolsActivePort` absent), le rendu visuel runtime reste `NOT_VERIFIED` et devra être vérifié via tests unitaires et contrôle build/lint.

---

## 2. Périmètre et fichiers inspectés

| Couche | Fichiers inspectés |
|---|---|
| Routage & Shell | `src/components/DashboardShell.tsx`, `src/components/ConnectedBusinessIntelligence.tsx`, `src/components/BusinessIntelligence.tsx` |
| Hooks BI | `src/components/bi/hooks/useBIDataAggregation.ts`, `src/components/bi/hooks/useBIUIState.ts`, `src/components/bi/hooks/useBIAiAdvisor.ts`, `src/components/bi/hooks/useBIExport.ts` |
| Onglet 1 — Executive | `src/components/bi/components/BIExecutiveKpis.tsx`, `src/components/bi/components/BIBranchDepartmentSection.tsx` |
| Onglet 2 — Workforce | `src/domains/analytics/components/WorkforceIntelligenceFramework.tsx` |
| Onglet 3 — Payroll | `src/components/bi/components/BIPayrollTab.tsx`, `src/components/bi/components/payroll/PayrollEmployeeScorecard.tsx` |
| Onglet 4 — Cost Centers | `src/components/bi/components/BICostCenterTab.tsx` |
| Onglet 5 — AI CFO & Reports | `src/components/bi/components/BIAiReportsTab.tsx`, `src/components/bi/hooks/useBIAiAdvisor.ts`, `src/components/bi/hooks/useBIExport.ts` |
| Onglet 6 — Predictive V3 | `src/domains/analytics/components/PredictiveIntelligenceCenter.tsx` |

---

## 3. Analyse détaillée par onglet

### Onglet 1 — Executive (`BIExecutiveKpis`, `ExecutiveIntelligenceCenter`, `ReconciliationBridge`, `BIBranchDepartmentSection`)
- **Constat :** `BIExecutiveKpis` consomme le snapshot calculé par `useBIDataAggregation` (`AnalyticsEngine.generateSnapshot`) et distingue correctement `cashVariation` en mode `CASH` et `operatingResult` en mode `ACCRUAL`. Les conversions passent par `NormalizedAmountResolver.convertFromHTG`.
- **Risque / Écart :** Le verrouillage de périmètre pour `MANAGER` dépend de `uiState.selectedBranchId`. Comme `useBIUIState` ne force pas `currentBranch.id` pour un `MANAGER`, un changement de filtre contextuel peut exposer les métriques consolidées (`ALL`).

### Onglet 2 — Workforce & Attendance (`WorkforceIntelligenceFramework`)
- **Constat :** Consomme `snapshot`, `transactions`, `employees`, `contracts`, `attendanceLogs`. Les taux de présence utilisent des états sémantiques (`LOADING`, `NO_DATA`, `VALID_ZERO`, `VALID_VALUE`, `ERROR`) dans `useBIDataAggregation.ts:708-735`.
- **Statut :** `PASS` (logique d'agrégation saine ; vérification visuelle `NOT_VERIFIED`).

### Onglet 3 — Payroll Analytics (`BIPayrollTab` & `src/components/bi/components/payroll/*`)
- **Constat :** Structure modulaire en 8 sous-sections (`OVERVIEW`, `LABOR_ECONOMICS`, `ATTENDANCE_CAPACITY`, `WORKFORCE_FORECASTING`, `COMPENSATION_MIX`, `ORGANIZATIONAL`, `SCORECARD`, `RECONCILIATION`).
- **Défaut P1 (`PayrollEmployeeScorecard.tsx:48`) :** Bug de précédence ternaire dans la résolution du nom salarié :
  ```ts
  const name = p.employeeName || (p as any).employee_name || emp?.name || emp?.displayName || (emp as any)?.firstName ? `${(emp as any).firstName || ""} ${(emp as any).lastName || ""}`.trim() : empId || "Salarié inconnu";
  ```
  Si `p.employeeName` est défini mais `emp.firstName`/`lastName` sont absents, `name` devient `""`.

### Onglet 4 — Cost Centers & Profitability (`BICostCenterTab`)
- **Constat :** Affiche `cashflowTimeline` (AreaChart) et `expenseCategoryChartData` (PieChart) avec `SafeChartContainer` et formatage dans la devise sélectionnée (`curr`).
- **Statut :** `PASS` (cohérent avec `useBIDataAggregation` ; rendu navigateur `NOT_VERIFIED`).

### Onglet 5 — Reports & AI CFO (`BIAiReportsTab`, `useBIAiAdvisor`, `useBIExport`)
- **Constat positif :** `useBIAiAdvisor` journalise l'action `GENERATE_AI_REPORT` via `onAddForensicLog`, appelle `/api/cfo/analyze`, et bascule proprement sur `FinancialRatioEngine.calculate` si l'API est indisponible. `useBIExport` protège contre l'injection CSV (`escapeCsvCell`).
- **Défaut P0 (`useBIExport.ts:67`) :** `financialStressScore: 100` est codé en dur au lieu d'utiliser `dataAgg.financialStressScore`.
- **Défaut P0 (`useBIExport.ts:58-90`) :** Absence de garde RBAC explicite avant d'exporter `filteredPayrolls` / `employeeScorecards` (données salariales individuelles) et absence de propagation explicite de `selectedCurrency` dans le contrat `useBIExport`.

### Onglet 6 — Predictive Intelligence (V3) (`PredictiveIntelligenceCenter`)
- **Défaut P0 (`PredictiveIntelligenceCenter.tsx:154-216`) :**
  - Lignes `174-175` : Fabrication rétroactive de 5 mois d'historique (`currentRevenue * (1 - i * 0.05)` et `currentExpenses * (1 - i * 0.04)`) lorsque `snapshot?.historicalTrends` est vide.
  - Lignes `188-206` : Projection systématique de 3 mois futurs avec des multiplicateurs codés en dur (`revMult = [1.05, 1.12, 1.20]`) sans vérifier l'existence d'un historique minimum (ex. `>= 3` mois réels). Doit basculer en `INSUFFICIENT_HISTORY` (en réutilisant `FinancialAnomalyAndForecastEngine` ou une garde explicite) lorsque l'historique est insuffisant.
- **Défaut P0 (`PredictiveIntelligenceCenter.tsx:219-231`) :**
  - Somme brute de `transactions.filter(t => t.type === "EXPENSE" || t.type === "PAYROLL")` sans filtrer `t.status !== "REVERSED"` ni normaliser les devises (HTG vs USD).

---

## 4. Tableau de synthèse obligatoire

| Domaine / Onglet | Statut | Preuve / Constat principal |
|---|---|---|
| 1. Executive | `PARTIAL` | SSOT `AnalyticsEngine` cohérent ; verrouillage succursale `MANAGER` non forcé dans `useBIUIState.ts`. |
| 2. Workforce & Attendance | `PASS` | États sémantiques `NO_DATA` / `VALID_ZERO` / `ERROR` présents (`useBIDataAggregation.ts:708-735`). |
| 3. Payroll Analytics | `PARTIAL` | 8 sous-modules structurés ; bug de précédence ternaire sur le nom (`PayrollEmployeeScorecard.tsx:48`). |
| 4. Cost Centers & Profitability | `PASS` | Consomme les agrégats consolidés dans la devise choisie (`BICostCenterTab.tsx:101-143`). |
| 5. Reports & AI CFO | `FAIL` | `financialStressScore: 100` codé en dur (`useBIExport.ts:67`), export paie sans garde RBAC explicite. |
| 6. Predictive Intelligence (V3) | `FAIL` | Historique et prévisions synthétiques (`1 - i * 0.05`, `[1.05, 1.12, 1.20]`), `REVERSED` et devises non filtrés (`PredictiveIntelligenceCenter.tsx:154-231`). |
| Isolation Tenant & RBAC | `PARTIAL` | `useBIUIState.ts` ne verrouille pas `selectedBranchId` pour `MANAGER` ; `isAuthorized` dans `BusinessIntelligence.tsx:93` à vérifier pour `AUDITOR`. |
| Rendu visuel navigateur | `NOT_VERIFIED` | Chrome DevTools indisponible sur l'hôte (`DevToolsActivePort` ENOENT). |

---

## 5. Plan d'action priorisé (Phase E)

1. **P0 — `PredictiveIntelligenceCenter.tsx` :** Supprimer la fabrication d'historique (`1 - i * 0.05`) et les multiplicateurs synthétiques (`[1.05, 1.12, 1.20]`) ; exiger au moins 3 périodes historiques réelles (`historicalTrends` ou séries réelles) sinon afficher explicitement l'état `INSUFFICIENT_HISTORY` ; exclure `status === "REVERSED"` et normaliser les montants en HTG via `NormalizedAmountResolver` dans `actualExpenditure`.
2. **P0 — `useBIUIState.ts` & `BusinessIntelligence.tsx` :** Verrouiller `selectedBranchId` sur `currentBranch.id` pour le rôle `MANAGER` (lorsque `currentBranch?.id` est défini) et inclure `AUDITOR` en lecture seule si autorisé tout en protégeant les actions d'écriture (`handleSaveSnapshot`).
3. **P0 — `useBIExport.ts` & `BusinessIntelligence.tsx` :** Passer le véritable `financialStressScore`, `currentRole` et `selectedCurrency` à `useBIExport`, bloquer l'export détaillé de paie/scorecards individuels pour les rôles non autorisés, et supprimer `financialStressScore: 100` codé en dur.
4. **P1 — `PayrollEmployeeScorecard.tsx` :** Corriger la précédence d'opérateur à la ligne 48 pour préserver `p.employeeName` / `emp.name` / `emp.displayName`.
5. **Validation :** Ajouter `src/tests/unit/analytics/DashboardSixTabsAudit.test.ts` couvrant les 6 onglets, exécuter Vitest ciblé + `npm run lint` + `npm run build`, puis livrer `FINOPS_DASHBOARD_IMPLEMENTATION_REPORT.md`.
