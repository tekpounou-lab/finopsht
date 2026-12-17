# FINOPS — GATE 10 : RAPPORT DE REMÉDIATION CORRECTIVE P0 / P1 / P2

**Date :** 2026-12-15  
**Référence audit source :** `FINOPS_GATE9_POST_REMEDIATION_AUDIT_REPORT.md`  
**Environnement source vérifié :** `/app/applet` (aucun dépôt `.git` local dans ce conteneur ; aucun déploiement Firestore / Vercel, aucune mutation de données de production, aucun commit/push effectué).

---

## 1. VERDICT GLOBAL

**VERDICT : `PARTIAL` (Remédiation logicielle & tests unitaires/d'intégration `PASS` à 100 % ; certification runtime Émulateur Firestore non exécutable localement faute de `java`)**

| Critère | Statut | Justification factuelle |
|---|---|---|
| Phases 1 à 7 (Code & Règles & Index) | **PASS** | Toutes les remédiations P0, P1 et P2 exigées par Gate 10 sont implémentées sans affaiblissement de sécurité. |
| Suites Vitest ciblées (27 fichiers) | **PASS** | **319 / 319 tests passés** (`139/139` Workspace & Sécurité + `180/180` Paie, Taxes ONA/OFATMA, Commission, Métriques). |
| Build production (`compile_applet`) | **PASS** | `Build succeeded - the applet is compiled`. |
| TypeScript (`tsc --noEmit` via `lint_applet`) | **PARTIAL (Baseline)** | **0 erreur** sur tous les fichiers modifiés ou créés. 1 erreur préexistante hors périmètre Gate 10 dans `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts(204,61)` (`TS2345`: `method_name` manquant dans `CallMetadataOptions`). |
| Émulateur Firestore (`rules-unit-testing`) | **BLOCKED (ENV)** | `which java` absent (`JAVA_NOT_FOUND`), provoquant `connect ECONNREFUSED 127.0.0.1:8088` lors de l'exécution de `FirestoreRuntimeSecurityCertification.test.ts`. |

---

## 2. SYNTHÈSE DES REMÉDIATIONS PAR PHASE

### PHASE 1 — P0 : Durcissement Firestore & Isolation Client

- **`firestore.rules`** :
  - Ajout des helpers `isTenantAuditor(bizId)`, `isTenantPayrollOrHrReader(bizId)`, `getActorEmployeeId()`, et `isSelfEmployeeRecord(data)`.
  - Durcissement des 10 collections critiques :
    - `ledger_transactions` : lecture limitée à `isSuperAdmin()`, `isTenantFinanceOrManager`, `isTenantAuditor`, `isTenantCashOperator`, ou `isSelfEmployeeRecord(resource.data)` ; écritures client bloquées (`allow create, update, delete: if false`).
    - `employees` : lecture par `isTenantPayrollOrHrReader` (incluant `auditor` en lecture seule) ou `isSelfEmployeeRecord` ; écritures strictement restreintes à `isTenantAdminOrManager` / `canValidateOrSealPayroll` sans auto-élévation.
    - `employee_contracts` : lecture limitée aux rôles RH/Paie/Audit du tenant ou au propriétaire de l'enregistrement (`isSelfEmployeeRecord`) ; création/modification/suppression client interdites aux rôles `EMPLOYEE` et `AUDITOR`.
    - `payroll_records` et `payrolls` : lecture limitée à `isTenantPayrollOrHrReader` ou `isSelfEmployeeRecord` ; écritures interdites aux employés/auditeurs et verrouillées dès que `status in ['SEALED', 'PAID', 'LOCKED']`.
    - `payslips` : lecture limitée à `isTenantPayrollOrHrReader` ou `isSelfEmployeeRecord` ; écritures client bloquées (`allow create, update, delete: if false`).
    - `payroll_cycles` : lecture restreinte à `isTenantPayrollOrHrReader` (un `EMPLOYEE` ne peut plus lister ni lire les cycles de paie tenant-wide via SDK client) ; transitions vers statuts scellés protégées par `canCreatePayrollCycle` / `canUpdatePayrollCycle`.
    - `salary_advances`, `payroll_bonuses`, `payroll_deductions` : lecture limitée à `isTenantPayrollOrHrReader` ou `isSelfEmployeeRecord` ; écritures réservées à `isTenantAdminOrManager` (jamais `EMPLOYEE` ni `AUDITOR`).
  - Gouvernance paie & workspace : `businesses/{businessId}/payrollPolicies/{policyId}`, `businesses/{businessId}/settings/workspace_controls`, `businesses/{businessId}/settings/tax_config`, et `businesses/{businessId}/settings/payroll_policies` verrouillés en écriture client (`allow create, update, delete: if false`, mutations exclusives via Admin SDK).
- **Hooks & Contextes client** :
  - **`src/contexts/BusinessContext.tsx`** : chargement de `usePayrollCycle` conditionné par `canReadTenantWideHrPayroll` afin d'éviter des lectures client interdites pour le rôle `EMPLOYEE`.
  - **`src/hooks/useRepositories.ts`** : scoping explicite sur `useEmployees`, `usePayrollRecords`, `useEmployeeContracts`, et `usePayslips` selon le rôle et l'identité du collaborateur.
  - **`src/components/DashboardShell.tsx`** : passage de `transactions={currentRole === "EMPLOYEE" ? [] : ledgerTransactions}` vers `<MyWorkspace>` pour empêcher toute fuite des écritures globales du tenant côté collaborateur.

---

### PHASE 2 — P0 : Cohérence Historique ONA / OFATMA & Taux 3 %

- **`src/components/payroll/services/PayrollCalculationEngine.ts`** :
  - `resolveTaxRatesForDate` unifie la résolution des schémas `cnssRate*`/`cnsRate*`/`survivalFloorHTG` et `ona*`/`ofatma*`/`socialContributions`, respecte `masterEnabled` / `enableTaxes` / `enable_social_taxes` indépendamment des sous-toggles, normalise les dates `YYYY-MM` et `YYYY-MM-DD` sans décalage horaire, et garantit le retour exclusif de nombres finis (aucun `undefined` ni `NaN`).
- **`src/domains/workspace/WorkspaceOperationsAdminService.ts`** :
  - `updatePayrollTaxGovernance` :
    - Corrige la valeur par défaut employeur OFATMA de `0.02` à `0.03` (`STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT`).
    - Préserve `payroll.enable_social_taxes: masterEnabled` et `socialContributions.enabled: masterEnabled` indépendamment de `onaEnabled` / `ofatmaEnabled`.
    - Vérifie les périodes clôturées dans **les deux collections** `payroll_cycles` ET `payroll_records` pour lever `CLOSED_PAYROLL_HISTORY_IMMUTABLE` en cas de modification rétroactive.
    - Persiste un schéma unifié complet (`cnssRateEmployee`, `cnssRateEmployer`, `cnsRateEmployee`, `cnsRateEmployer`, `survivalFloorHTG`, `masterEnabled`, `onaEnabled`, `ofatmaEnabled`, `onaEmployeeRate`, `onaEmployerRate`, `ofatmaEmployeeRate`, `ofatmaEmployerRate`) dans `businesses/{businessId}/payrollPolicies/*` et dans `business_settings.tax_config.history`.
  - `getPayrollTaxGovernance` normalise la lecture depuis la sous-collection `payrollPolicies` ainsi que l'historique hérité `tax_config.history`.
- **`src/components/admin/settings/sections/PayrollTaxConfigurationSection.tsx`** :
  - Correction du défaut employeur OFATMA à `3` % (`0.03`), conservation de `masterEnabled` indépendant dans `payroll.enable_social_taxes` / `socialContributions.enabled`, ajout de `idemKeyRef` + `payloadSignature` + garde `isSaving`, et affichage explicite des erreurs de chargement via `setErrorMessage`.
- **`src/services/payroll/WorkspacePayrollSimulator.ts`** & **`src/pages/employee/MyWorkspace.tsx`** & **`src/pages/employee/components/MySalesAndExpensesSection.tsx`** :
  - Propagation complète de `ctxRes.payrollTaxHistory` depuis `/api/workspace/context` jusqu'à `WorkspacePayrollSimulator.simulate`.
  - Support natif de `input.payrollTaxHistory` dans `WorkspacePayrollSimulator.simulate` (injection dans `policySource.history`) et lecture des taux stockés sur les bulletins clôturés (`PAIE_CLOTUREE`).

---

### PHASE 3 — P1 : RBAC & Périmètre Succursale (Branch Scope)

- **`src/domains/accounting/security/BackendAuthorizationService.ts`** :
  - Retrait de `"WORKSPACE_SETTINGS_WRITE"` de `businessLevelOps` (`assertBranchScope`). Un `MANAGER` rattaché à une succursale (`branch_id` présent) est désormais soumis au contrôle de périmètre succursale.
  - Exception conservée exclusivement pour un `MANAGER` d'entreprise sans `branch_id` assigné sur `WORKSPACE_SETTINGS_WRITE`, `WORKSPACE_EXPENSE_DECISION`, et `WORKSPACE_EXPENSE_CLAIM`.
- **`src/domains/workspace/WorkspaceOperationsAdminService.ts`** :
  - `updateWorkspaceSettings` bloque un `MANAGER` rattaché à une succursale s'il tente d'altérer `GLOBAL`, une succursale étrangère, ou un collaborateur d'une autre succursale (`FORBIDDEN_BRANCH_ACCESS`).
  - Remplacement de tout fallback silencieux `"main"` par `resolveBranchScopeStrict` (lève `MISSING_BRANCH_SCOPE` si la succursale cible est manquante).
- **`src/pages/employee/MyWorkspace.tsx`** :
  - Suppression des fallbacks silencieux `"BIZ_MAIN"` remplacés par `""`.

---

### PHASE 4 — P1 : Idempotence Financière & Clés Stables

- **`src/domains/workspace/WorkspaceOperationsAdminService.ts`** :
  - Ajout de `requireExplicitIdempotencyKey` (lève `MISSING_IDEMPOTENCY_KEY` -> HTTP 400 dans `server.ts`) sur toutes les mutations workspace & politiques fiscales :
    - `createWorkspaceCommercialTransaction`
    - `createExpenseClaim`
    - `submitExpenseClaim`
    - `decideExpenseClaim`
    - `postExpenseClaimToLedger`
    - `updateWorkspaceSettings`
    - `updatePayrollTaxGovernance`
  - Validation placée en tout début de `submitExpenseClaim`, `decideExpenseClaim` et `postExpenseClaimToLedger` avant toute lecture documentaire Firestore.
- **UI (`MySalesAndExpensesSection.tsx`, `WorkspaceControlsSection.tsx`, `PayrollTaxConfigurationSection.tsx`)** :
  - Clés d'idempotence liées à la signature du payload (`txLastSigRef` / `expLastSigRef` / `globalIdemRef` / `ovrIdemRef` / `rmIdemRef` / `idemKeyRef`) : identiques en cas de retry réseau d'un même payload, régénérées uniquement après succès ou modification du formulaire, avec verrouillage `isSaving`.

---

### PHASE 5 — P1 : Alignement `PayrollService` / `WorkspacePayrollSimulator` & Bug C2

- **`src/services/CommissionEngine.ts`** :
  - `resolveCommissionRate` prend désormais en charge `historical_commission_rates` depuis `contract` **ou** en repli depuis `employee` lorsqu'une `saleDate` est fournie.
- **`src/services/payroll/PayrollService.ts`** :
  - Import de `CommissionEngine`, ajout optionnel de `employeeContracts` dans `ProcessPayrollCycleOptions`, résolution du taux historique par date de transaction et prise en compte de `commission_amount` / `metadata.commissionSnapshot.commissionAmount`.
  - Isolation stricte par devise (`HTG` vs `USD`) selon `cycleCurrency`, prise en charge homogène des catégories `SALE`/`SALES`/`SERVICE`/`SERVICES` et exclusion de `CANCELLED`/`CANCELED`/`VOID`/`PENDING`/`REJECTED`/`DRAFT`.
  - Initialisation fiable de `taxConfig` depuis `policies` même en l'absence de document `tax_config` ou de `PayrollPolicyResolver`, et persistance de `onaEnabled`, `ofatmaEnabled`, des taux effectifs et de `currency` sur chaque `PayrollRecord`.
  - **Correction bug C2 (présences)** : suppression de `&& isHourly` dans le bloc `if (hasAttendanceRecord)` (`if (!hasWorkedDaysOrPointage && !hasExplicitHours && !hasSalesActivity) return false;`) tout en conservant `isHourly && isAttendanceRequired` pour les travailleurs sans enregistrement de présence.
- **`src/services/payroll/WorkspacePayrollSimulator.ts`** & **`src/pages/employee/MyWorkspace.tsx`** :
  - Suppression de l'heuristique `dayOfMonth <= 15` / `>= 16` dans `MyWorkspace.tsx`.
  - Exclusion de `CANCELED`, `PENDING`, `REJECTED`, `DRAFT` dans `unclosedLiveCommissions`.

---

### PHASE 6 — P1 : Séparation des Pouvoirs 3 Voies (Maker-Checker) & Notes de Frais

- **`src/domains/workspace/WorkspaceOperationsAdminService.ts`** :
  - `postExpenseClaimToLedger` interdit à l'approbateur (`reviewedByUid === ctx.uid`) de comptabiliser sa propre approbation au Grand Livre (`MAKER_CHECKER_VIOLATION`, HTTP 403), vérifié avant transaction et à l'intérieur de `validateAndWrite`.
- **`src/pages/employee/components/MySalesAndExpensesSection.tsx`** :
  - Contrôle UI 3 voies : `canPostThisClaim = canDecideClaims && !isOwnerOfClaim && !isApproverOfClaim` avec message explicatif lorsque l'approbateur consulte une note approuvée par lui-même.
  - Sélecteur explicite du mode de règlement (`PAYABLE` -> `2100`, `CASH` -> `1000`, `BANK` -> `1010`).
  - Remontée des erreurs `refreshClaimsOnly` via `toast.error` (suppression du `catch {}` silencieux).

---

### PHASE 7 — P2 : Performance Firestore & Index Composites

- **`src/domains/workspace/WorkspaceOperationsAdminService.ts`** :
  - Remplacement des scans globaux par tenant sur `ledger_transactions` et `expense_claims` dans `getWorkspaceContext` et `getScopedWorkspaceTransactions` par `queryScopedLedgerTransactions` (`orderBy("date", "desc").limit(250)` filtré sur `employeeId`, `employee_id`, `employeeUid`, `createdBy`, `employeeEmail`) et `queryScopedExpenseClaims` (`orderBy("createdAt", "desc").limit(200)`), ainsi que `workspace_settings_history` borné à `limit(50)`.
- **`firestore.indexes.json`** :
  - Ajout des index composites requis pour `expense_claims` (`business_id + employeeUid + createdAt DESC`, en complément de `employeeId`) et `ledger_transactions` (`business_id + {employeeId, employee_id, employeeUid, createdBy, employeeEmail} + date DESC`).

---

## 3. FICHIERS MODIFIÉS & CRÉÉS

### Fichiers modifiés (code source, règles & index)
- `firestore.rules`
- `firestore.indexes.json`
- `src/contexts/BusinessContext.tsx`
- `src/hooks/useRepositories.ts`
- `src/components/DashboardShell.tsx`
- `src/domains/accounting/security/BackendAuthorizationService.ts`
- `src/domains/workspace/WorkspaceOperationsAdminService.ts`
- `src/components/payroll/services/PayrollCalculationEngine.ts`
- `src/services/CommissionEngine.ts`
- `src/services/payroll/PayrollService.ts`
- `src/services/payroll/WorkspacePayrollSimulator.ts`
- `src/components/admin/settings/sections/PayrollTaxConfigurationSection.tsx`
- `src/components/admin/settings/sections/WorkspaceControlsSection.tsx`
- `src/pages/employee/MyWorkspace.tsx`
- `src/pages/employee/components/MySalesAndExpensesSection.tsx`

### Fichiers de tests modifiés & créés
- `src/tests/unit/security/P025FirestoreFinancialRules.test.ts` (alignement assertion lecture `ledger_transactions`)
- `src/tests/unit/workspace/WorkspaceRemediation.test.ts` (mock `.orderBy()` / `.limit()`, séparation manager global vs manager de branche, séparation 3 voies notes de frais)
- `src/tests/unit/workspace/Gate10SecurityAndPayrollRemediation.test.ts` (**nouveau** — 9 scénarios vérifiant toutes les exigences P0/P1/P2 des phases 1 à 7)
- `FINOPS_GATE10_CORRECTIVE_REMEDIATION_REPORT.md` (**nouveau** — présent rapport)

---

## 4. PREUVES D'EXÉCUTION (SORTIES EXACTES)

### 4.1 Suites Workspace, Sécurité & Gate 10 (13 fichiers — 139 tests)
```text
npx vitest run \
  src/tests/unit/workspace/WorkspaceRemediation.test.ts \
  src/tests/unit/workspace/Gate10SecurityAndPayrollRemediation.test.ts \
  src/tests/unit/security/P025FirestoreFinancialRules.test.ts \
  src/tests/unit/security/P026FunctionalRulesReadiness.test.ts \
  src/tests/unit/security/P027ResidualCollectionsHardening.test.ts \
  src/tests/unit/security/PhaseD4B24RulesHardening.test.ts \
  src/tests/unit/security/SettingsRbacAndGovernance.test.ts \
  src/tests/unit/security/SettingsP2Sections.test.ts \
  src/tests/unit/security/RbacStep4OperationalProfileEnforcement.test.ts \
  src/tests/unit/security/RbacStep2PayrollCheckerAndMakerChecker.test.ts \
  src/tests/unit/security/P021BackendLedgerWrites.test.ts \
  src/tests/unit/security/P028FinalRBACIntegrity.test.ts \
  src/tests/unit/Phase21FirestoreRulesHardening.test.ts

Test Files  13 passed (13)
     Tests  139 passed (139)
```

### 4.2 Suites Paie, Taxes ONA/OFATMA, Commissions & Métriques (14 fichiers — 180 tests)
```text
npx vitest run \
  src/tests/unit/PayrollAdversarialValidation.test.ts \
  src/tests/unit/PayrollCalculationEngine.test.ts \
  src/tests/unit/PayrollCalculationRules.test.ts \
  src/tests/unit/PayrollDeduplicationAndTax.test.ts \
  src/tests/unit/PayrollMathematicalStatutoryAccountingIntegrity.test.ts \
  src/tests/unit/PayrollPolicyEndToEndProof.test.ts \
  src/tests/unit/PayrollPolicyOperational.test.ts \
  src/tests/unit/PayrollPolicyPersistenceVerification.test.ts \
  src/tests/unit/PayrollSecurityFixPhase4C.test.ts \
  src/tests/unit/TaxPolicyEngine.test.ts \
  src/tests/unit/DualSidePayrollContributionsPhase13.test.ts \
  src/tests/unit/CommissionEngine.test.ts \
  src/tests/unit/employee/MetricsCardsWorkspaceSync.test.tsx \
  src/tests/unit/cash/OperationalProfileWorkflow.test.ts

Test Files  14 passed (14)
     Tests  180 passed (180)
```
*(Inclut le cas `C2: Salaried worker with 0 worked hours/pointages is automatically excluded per attendance rule` désormais `PASS`.)*

### 4.3 Compilation & TypeScript (`compile_applet` + `lint_applet`)
- **`compile_applet`** : `Build succeeded - the applet is compiled`
- **`lint_applet` (`tsc --noEmit`)** : aucune erreur dans les fichiers Gate 10 ; 1 erreur préexistante inchangée hors périmètre :
  ```text
  src/tests/unit/security/VercelWifFirebaseAdmin.test.ts(204,61): error TS2345:
  Argument of type '{ service_url: string; }' is not assignable to parameter of type 'CallMetadataOptions'.
    Property 'method_name' is missing in type '{ service_url: string; }' but required in type 'CallMetadataOptions'.
  ```

### 4.4 Émulateur Firestore (`FirestoreRuntimeSecurityCertification.test.ts`)
- `which java` -> `JAVA_NOT_FOUND`
- `npx vitest run src/tests/integration/FirestoreRuntimeSecurityCertification.test.ts` -> `TypeError: fetch failed` (`Caused by: Error: connect ECONNREFUSED 127.0.0.1:8088`, 8 tests skipped).

---

## 5. LIMITES RESTANTES & PROCHAINES ÉTAPES AVANT MISE EN PRODUCTION

1. **Certification Émulateur Firestore (Obligatoire avant `firebase deploy --only firestore`)** : Exécuter les suites `src/tests/integration/*.test.ts` (notamment `FirestoreRuntimeSecurityCertification.test.ts` et `ModGov6PayloadBypassRemediation.test.ts`) dans un environnement CI doté d'OpenJDK et de l'émulateur Firestore sur le port `8088` pour valider dynamiquement les règles `firestore.rules` durcies.
2. **Déploiement manuel contrôlé des règles et index** : Déployer conjointement `firestore.indexes.json` puis `firestore.rules` après validation en CI (aucun déploiement effectué lors de cette phase).
3. **Correction test préexistant hors périmètre** : Mettre à jour l'argument `{ service_url, method_name }` dans `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts(204,61)` pour retrouver `tsc --noEmit` à 0 erreur globale.
