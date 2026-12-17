# FINOPS V1 — COMMIT MANIFEST

**Date :** 2026-12-09  
**Branche cible :** `main`  
**Base HEAD :** `000f596` (`docs(security): add P0 financial security audit reports`)  
**État de l'index :** Aucun fichier stagé (`git diff --cached --stat` vide)

---

## 1. FICHIERS SOURCE, RÈGLES & TESTS À INCLURE DANS LA RELEASE V1

### 1.1 Configuration Firebase & Règles de sécurité
- `firebase.json` *(modifié — ajout `storage.rules` et configuration émulateur Storage `127.0.0.1:9199`)*
- `firestore.rules` *(modifié — `accounting_periods`, `kyc_submissions`, durcissement tenant/RBAC)*
- `storage.rules` *(nouveau — blocage strict de tout accès direct client sur `kyc/{businessId}/{allPaths=**}` et `{allPaths=**}`)*

### 1.2 Backend, Libs & Observabilité
- `server.ts` *(modifié)*
- `src/lib/firebase.ts` *(modifié)*
- `src/lib/firebaseAdmin.ts` *(modifié — garde `FINOPS_EMULATOR_ONLY`, `getAdminStorageBucket()`)*
- `src/services/observability/Logger.ts` *(modifié)*

### 1.3 Domaines métier, Services, Repositories & Types
- `src/types/accounting.ts` *(modifié)*
- `src/domains/accounting/services/LedgerAdminService.ts` *(modifié)*
- `src/domains/accounting/services/AccountingPeriodService.ts` *(nouveau)*
- `src/domains/accounting/services/BankReconciliationAdminService.ts` *(nouveau)*
- `src/domains/analytics/services/FinancialAlertAdminService.ts` *(nouveau)*
- `src/domains/analytics/services/FinancialAnomalyAndForecastEngine.ts` *(nouveau)*
- `src/domains/analytics/utils/predictiveForecastUtils.ts` *(nouveau)*
- `src/domains/cash/services/CashContainerAdminService.ts` *(modifié)*
- `src/domains/cash/services/TillSessionAdminService.ts` *(modifié)*
- `src/domains/cash/services/TillBalanceCalculator.ts` *(nouveau)*
- `src/domains/currency/` *(nouveau — services de conversion et taux centraux)*
- `src/domains/staff/services/BadgeAdminService.ts` *(nouveau)*
- `src/services/EnterpriseReportingEngine.ts` *(modifié)*
- `src/services/business/BusinessAdministrationRepository.ts` *(modifié)*
- `src/services/currency/` *(nouveau)*
- `src/services/governance/` *(nouveau)*
- `src/services/kyc/` *(nouveau — `KycService.ts` et stockage privé)*
- `src/repositories/BadgeRepository.ts` *(modifié)*
- `src/repositories/CurrencyRateRepository.ts` *(modifié)*
- `src/repositories/accounting/BankReconciliationRepository.ts` *(modifié)*
- `src/repositories/analytics/` *(nouveau)*

### 1.4 Interface utilisateur (Pages, Composants & Hooks)
- `src/pages/FinanceLedger.tsx` *(modifié)*
- `src/components/BusinessIntelligence.tsx` *(modifié)*
- `src/components/ConnectedBusinessIntelligence.tsx` *(modifié)*
- `src/components/ConnectedPersonnel.tsx` *(modifié)*
- `src/components/admin/settings/BusinessAdministrationCenter.tsx` *(modifié)*
- `src/components/admin/settings/sections/AiAssistantSection.tsx` *(modifié)*
- `src/components/admin/settings/sections/DataManagementSection.tsx` *(modifié)*
- `src/components/admin/settings/sections/IntegrationSection.tsx` *(modifié)*
- `src/components/admin/settings/sections/ModulesAndFeaturesSection.tsx` *(modifié)*
- `src/components/admin/settings/sections/RolesPermissionsSection.tsx` *(modifié)*
- `src/components/admin/settings/sections/SecurityAuditSection.tsx` *(modifié)*
- `src/components/admin/settings/utils/` *(nouveau)*
- `src/components/analytics/FinancialIntelligencePanel.tsx` *(nouveau)*
- `src/components/bi/components/payroll/PayrollEmployeeScorecard.tsx` *(modifié)*
- `src/components/bi/hooks/useBIDataAggregation.ts` *(modifié)*
- `src/components/bi/hooks/useBIExport.ts` *(modifié)*
- `src/components/bi/hooks/useBIUIState.ts` *(modifié)*
- `src/components/cash/CashConsole.tsx` *(modifié)*
- `src/components/cash/CashSettlementsPanel.tsx` *(nouveau)*
- `src/components/cash/CentralExchangeRatesPanel.tsx` *(nouveau)*
- `src/components/cash/TodayRatesEditor.tsx` *(modifié)*
- `src/components/ledger/BankReconciliationConsole.tsx` *(modifié)*
- `src/components/staff/EmployeeBadgeCard.tsx` *(modifié)*
- `src/components/staff/EmployeeBadgePreviewDialog.tsx` *(modifié)*
- `src/components/staff/EmployeeDirectory.tsx` *(modifié)*
- `src/components/staff/EmployeeProfileDialog.tsx` *(modifié)*
- `src/domains/analytics/components/PredictiveIntelligenceCenter.tsx` *(modifié)*

### 1.5 Tests unitaires & de sécurité
- `src/tests/unit/security/P023BackendCashAndSafeWrites.test.ts` *(modifié)*
- `src/tests/unit/security/GovernanceExportServer.test.ts` *(nouveau)*
- `src/tests/unit/security/KycWorkflow.test.ts` *(nouveau)*
- `src/tests/unit/security/SettingsP2Sections.test.ts` *(nouveau)*
- `src/tests/unit/security/SettingsRbacAndGovernance.test.ts` *(nouveau)*
- `src/tests/unit/accounting/` *(nouveau — inclut `AccountingPeriodClose.test.ts`)*
- `src/tests/unit/analytics/` *(nouveau — inclut `DashboardSixTabsAudit.test.ts`)*
- `src/tests/unit/currency/` *(nouveau)*
- `src/tests/unit/staff/` *(nouveau)*
- `src/tests/unit/cash/CashSettlementsPanel.test.ts` *(nouveau)*
- `src/tests/unit/cash/TillsLifecycleAndIntegrity.test.ts` *(nouveau)*

---

## 2. RAPPORTS & DOCUMENTATION (À COMMITER SÉPARÉMENT OU EN LOT DOCS)

- `FINOPS_V1_FINAL_RELEASE_GATE.md` *(nouveau)*
- `FINOPS_V1_COMMIT_MANIFEST.md` *(nouveau)*
- `FINOPS_V1_PRODUCTION_DEPLOYMENT_CHECKLIST.md` *(nouveau)*
- Rapports d'audit, de remédiation et de validation déjà présents à la racine : `FINOPS_*.md`, `FINAYITI_*.md` (rapports historiques conservés), et `security/reports/finayiti-gap-analysis/p0-3-3-2/`.

---

## 3. EXCLUSIONS STRICTES (NE JAMAIS COMMITER)

Les éléments suivants ne doivent **en aucun cas** être ajoutés à un commit :

- `.env`, `.env.local`, et tout fichier d'environnement contenant des clés/secrets.
- Tout fichier de credentials Firebase / compte de service JSON.
- `firestore-debug.log` et tout fichier de log local ou sortie d'émulateur.
- `dist/` (`dist/server.cjs`, `dist/server.cjs.map`, `dist/assets/`).
- `api/_server.cjs` et `api/_server.cjs.map`.
- Fichiers temporaires, données personnelles ou documents KYC de test.
