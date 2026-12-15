# FINOPS ERP — RAPPORT DE REMÉDIATION WORKSPACE / VENTES & FINANCES

**Référence d'audit :** `FINOPS_WORKSPACE_SALES_FINANCE_AUDIT_REPORT.md`  
**Portée :** Phases 1 à 8 (Paramètres administratifs, Saisie commerciale Vente/Service, Notes de frais avec Maker-Checker, Correction HTTP 403 & Isolation RBAC, Simulation unifiée de paie, Gouvernance indépendante ONA/OFATMA, Cohérence/Qualité UX, Suite de tests & Build)

---

## 1. VERDICT PAR PHASE

| Phase | Domaine | Verdict | Synthèse |
|---|---|---|---|
| **Phase 1** | Paramètres administratifs (`sales_enabled`, `services_enabled`, `expense_claims_enabled`) | **PASS** | Configuration persistée par entreprise, surcharges branche/collaborateur, accès restreint `OWNER`/`MANAGER`/`ADMIN`/`SUPER_ADMIN`, journal immuable `workspace_settings_history`. |
| **Phase 2** | Boutons & Modal commun « Nouvelle transaction » | **PASS** | Boutons distincts `Saisir une vente` et `Saisir un service` ouvrant un modal commun pré-sélectionné ; double contrôle `operationalProfilePolicy` + toggles admin côté UI et Backend (`vendeur` = produits uniquement, `polyvalent` = produits + services, `teller` = interdit, profil inconnu/manquant = refus par défaut, `barber` = alias legacy `vendeur` uniquement pour `EMPLOYEE`). |
| **Phase 3** | Workflow réel Notes de frais (`expense_claims`) | **PASS** | Statuts `DRAFT` → `PENDING` → `APPROVED` / `REJECTED` → `POSTED`, isolation hors `ledger_transactions` jusqu'au posting final, blocage `AUDITOR`, séparation stricte Maker-Checker côté serveur. |
| **Phase 4** | Correction HTTP 403 & Isolation Firestore | **PASS** | `EMPLOYEE` n'est pas ajouté à `LEDGER_WRITE` ; endpoints dédiés `/api/workspace/*` avec authentification JWT + anti-usurpation `employeeId` + isolation stricte des transactions collaborateur ; suppression du fallback client direct sur `ledger_transactions` ; fermeture des contournements `workspace_ledger_tx` et `emp_ledger_transactions` dans `SubscriptionAccessControl`. |
| **Phase 5** | Simulation unifiée de rémunération (`WorkspacePayrollSimulator`) | **PASS** | Réutilisation des moteurs officiels (`CommissionEngine`, `TaxPolicyEngine`, `resolveTaxRatesForDate`), séparation stricte `HTG`/`USD`, exclusion `REVERSED`/`CANCELLED`/`PENDING`, prise en compte taux historiques, avances, primes, retenues, part employé/employeur ONA & OFATMA, états `ESTIMATION_EN_COURS` / `CALCULE_MOTEUR_PAIE` / `PAIE_CLOTUREE`, séparation des notes de frais. |
| **Phase 6** | Gouvernance indépendante ONA / OFATMA | **PASS** | Toggles et taux indépendants ONA et OFATMA avec date d'entrée en vigueur (`effectiveFrom`), historique versionné (`ACTIVE`/`SUPERSEDED`) dans `businesses/{id}/payrollPolicies`, blocage serveur des modifications rétroactives sur cycles de paie clôturés (`CLOSED_PAYROLL_HISTORY_IMMUTABLE`). |
| **Phase 7** | Qualité, Persistance & Ergonomie | **PASS** | Conservation `payment_method`, `paymentMethod`, `employee_email`, `transactionKind` dans `LedgerRepository` ; clé d'idempotence + anti-double soumission ; suppression des fallbacks silencieux (`BIZ_DEFAULT`, `BRANCH_DEFAULT`, `2026-08-24`) ; date locale Haïti (`getHaitiLocalDate()`) ; filtres (`type`, `devise`, `statut`, `période`, `recherche`) + pagination ; suppression de l'heuristique cassée `dayOfMonth <= 15`. |
| **Phase 8** | Tests automatisés, Build & Validation | **PASS** | 120/120 tests Vitest passés sur 9 suites ; `compile_applet` (build Vite production) réussi ; `tsc --noEmit` sans erreur dans tous les fichiers créés ou modifiés (1 erreur pré-existante isolée dans un fichier de test non lié `VercelWifFirebaseAdmin.test.ts`). |

---

## 2. INVENTAIRE DES FICHIERS CRÉÉS ET MODIFIÉS

### Fichiers créés
- `/src/types/workspace.ts` — Contrats TypeScript pour `WorkspaceControlsSettings`, `EffectiveWorkspaceControls`, `WorkspaceSettingsChangeLog`, `ExpenseClaim` et `PayrollSimulationCurrencyBreakdown`.
- `/src/domains/workspace/workspaceSettingsPolicy.ts` — Résolution hiérarchique des paramètres (`GLOBAL` → `BRANCH` → `EMPLOYEE`), évaluation combinée RBAC + `operationalProfilePolicy` + toggles administratifs, utilitaire `getHaitiLocalDate()`.
- `/src/domains/workspace/WorkspaceOperationsAdminService.ts` — Service backend transactionnel (contexte `/workspace`, transactions commerciales `SALE`/`SERVICE`, mise à jour auditée des paramètres, cycle de vie `expense_claims`, gouvernance versionnée ONA/OFATMA).
- `/src/services/payroll/WorkspacePayrollSimulator.ts` — Moteur unifié de simulation de paie multi-devises pour `/workspace`.
- `/src/components/admin/settings/sections/WorkspaceControlsSection.tsx` — Interface d'administration globale, par branche et par collaborateur avec journal d'audit des modifications.
- `/src/tests/unit/workspace/WorkspaceRemediation.test.ts` — Suite automatisée (12 scénarios complets : permissions, sécurité, workflow notes de frais, simulation de paie, gouvernance ONA/OFATMA).
- `/FINOPS_WORKSPACE_SALES_FINANCE_REMEDIATION_REPORT.md` — Présent rapport.

### Fichiers modifiés
- `/src/types.ts` — Ajout optionnel `periodKey` sur `PayrollCycle` et `transactionKind` + sources `"WORKSPACE" | "EXPENSE_CLAIM"` sur `LedgerTransaction`.
- `/src/types/payrollPolicy.ts` — Ajout du drapeau `enabled?: boolean` sur `cnssOna` et `ofatmaCns`.
- `/src/services/payroll/TaxPolicyEngine.ts` — Support indépendant `isOnaEnabled` / `isOfatmaEnabled` et propagation `onaEnabled` / `ofatmaEnabled`.
- `/src/services/payroll/PayrollPolicyResolver.ts` — Propagation des drapeaux indépendants ONA / OFATMA.
- `/src/components/payroll/services/PayrollCalculationEngine.ts` — Retour systématique de `onaEnabled` et `ofatmaEnabled` dans `resolveTaxRatesForDate`.
- `/src/services/payroll/PayrollService.ts` — Alignement de la configuration fiscale et exclusion des transactions invalides (`REVERSED`, `CANCELLED`, `PENDING`).
- `/src/domains/accounting/security/BackendAuthorizationService.ts` — Ajout des opérations dédiées `WORKSPACE_COMMERCIAL_SALE`, `WORKSPACE_EXPENSE_CLAIM`, `WORKSPACE_EXPENSE_DECISION`, `WORKSPACE_SETTINGS_WRITE`, `PAYROLL_TAX_POLICY_WRITE` sans ouvrir `LEDGER_WRITE` au rôle `EMPLOYEE`.
- `/server.ts` — Enregistrement des routes `/api/workspace/*` et `/api/payroll/tax-policy` avec authentification Firebase JWT et mapping HTTP centralisé.
- `/src/repositories/LedgerRepository.ts` — Préservation de `employee_email`, `payment_method`, `paymentMethod` et `transactionKind` vers `/api/ledger/entries`.
- `/src/services/security/SubscriptionAccessControl.ts` — Fermeture des préfixes `workspace_ledger_tx` et `emp_ledger_transactions` (normalisation `/` et `:` pour empêcher tout contournement).
- `/src/components/admin/settings/BusinessAdministrationCenter.tsx` — Intégration de la section `WORKSPACE_CONTROLS` autorisée pour `SUPER_ADMIN`, `OWNER`, `ADMIN`, `MANAGER`.
- `/src/components/admin/settings/sections/PayrollTaxConfigurationSection.tsx` — Pilotage indépendant ONA / OFATMA, date `effectiveFrom`, historique versionné immuable, appel `PUT /api/payroll/tax-policy` sans `window.alert`.
- `/src/components/DashboardShell.tsx` — Transmission de `salaryAdvances`, `payrollBonuses` et `payrollDeductions` vers `MyWorkspace`.
- `/src/pages/employee/MyWorkspace.tsx` — Chargement authentifié via `/api/workspace/context`, suppression des écouteurs temps réel non autorisés sur `ledger_transactions`, transmission des données réelles à `MySalesAndExpensesSection`.
- `/src/pages/employee/components/MySalesAndExpensesSection.tsx` — Refonte complète (boutons `Saisir une vente` / `Saisir un service`, modal commun « Nouvelle transaction », workflow complet des notes de frais + modale d'approbation/comptabilisation Maker-Checker, simulateur unifié multi-devises `HTG`/`USD`, filtres, pagination, états vides/erreurs assainis).
- `/firestore.rules` — Ajout des règles `expense_claims` et `workspace_settings_history` (règles `ledger_transactions` et catch-all inchangées). **Non déployé automatiquement.**
- `/firestore.indexes.json` — Ajout de 4 index composites (`expense_claims`, `workspace_settings_history`, `ledger_transactions`).

---

## 3. NOUVELLES ROUTES BACKEND & CONTRÔLES SERVEUR

- `GET /api/workspace/context` — Retourne contrôles effectifs, paramètres globaux, transactions du collaborateur uniquement, notes de frais filtrées, politique fiscale active et historique.
- `GET /api/workspace/transactions` — Liste strictement limitée aux écritures du collaborateur authentifié (`LEDGER_READ`).
- `PUT /api/workspace/settings` — Mise à jour des toggles `sales_enabled`, `services_enabled`, `expense_claims_enabled` (portée `GLOBAL`, `BRANCH`, `EMPLOYEE`) réservée à `OWNER`/`MANAGER`/`ADMIN`/`SUPER_ADMIN` avec écriture atomique dans `workspace_settings_history`.
- `POST /api/workspace/sales` — Enregistrement en partie double d'une vente (`SALE`, crédit `4100`) ou prestation (`SERVICE`, crédit `4000`) avec vérification stricte du profil opérationnel, des toggles admin, de l'anti-usurpation `employeeId`, du verrouillage de période comptable et des cycles de paie clôturés, et de l'idempotence.
- `GET /api/workspace/expense-claims` — Lecture scopée des notes de frais.
- `POST /api/workspace/expense-claims` — Création d'une note de frais en `DRAFT` ou `PENDING` (interdit à `AUDITOR`, jamais écrite dans `ledger_transactions` à ce stade).
- `POST /api/workspace/expense-claims/:claimId/submit` — Passage `DRAFT` → `PENDING` par l'auteur uniquement.
- `POST /api/workspace/expense-claims/:claimId/decision` — Passage `PENDING` → `APPROVED` ou `REJECTED` avec motif obligatoire et séparation Maker-Checker stricte.
- `POST /api/workspace/expense-claims/:claimId/post` — Passage `APPROVED` → `POSTED` avec génération atomique d'une écriture `EXPENSE` (`6000` / `1000|1010|2100`) dans `ledger_transactions`, blocage du double posting et Maker-Checker.
- `GET /api/payroll/tax-policy` & `PUT /api/payroll/tax-policy` — Lecture et mise à jour indépendante ONA / OFATMA avec contrôle d'immuabilité sur les cycles clôturés (`CLOSED_PAYROLL_HISTORY_IMMUTABLE`).

---

## 4. RÉSULTATS DES VALIDATIONS EXÉCUTÉES

### Suite Vitest (9 fichiers, 120 tests)
Commande exécutée :
```bash
npx vitest run \
  src/tests/unit/workspace/WorkspaceRemediation.test.ts \
  src/tests/unit/TaxPolicyEngine.test.ts \
  src/tests/unit/security/P021BackendLedgerWrites.test.ts \
  src/tests/unit/security/P025FirestoreFinancialRules.test.ts \
  src/tests/unit/security/PhaseD4B24RulesHardening.test.ts \
  src/tests/unit/security/SettingsRbacAndGovernance.test.ts \
  src/tests/unit/security/RbacStep4OperationalProfileEnforcement.test.ts \
  src/tests/unit/cash/OperationalProfileWorkflow.test.ts \
  src/tests/unit/employee/MetricsCardsWorkspaceSync.test.tsx
```
- **Résultat observé :** `Test Files 9 passed (9)` | `Tests 120 passed (120)` (`WorkspaceRemediation.test.ts` : `12 passed`).

### Build de production (`compile_applet`)
- **Résultat observé :** `Build succeeded - the applet is compiled`.

### Vérification TypeScript (`lint_applet` / `tsc --noEmit`)
- **Fichiers créés/modifiés pour cette remédiation :** `0 erreur TypeScript`.
- **Erreur pré-existante hors périmètre détectée par `tsc --noEmit` :**
  - `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts(204,61): error TS2345` (non modifié afin de respecter la portée minimale de la tâche).

---

## 5. DÉPENDANCES & ACTIONS RESTANTES

1. **Déploiement Firestore :** `firestore.rules` et `firestore.indexes.json` ont été mis à jour localement mais **n'ont pas été déployés** (`deploy_firebase` non exécuté volontairement). Un déploiement manuel contrôlé est requis avant utilisation en environnement Firebase réel.
2. **Correction test pré-existant :** Corriger ultérieurement la signature de test dans `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts:204` (`method_name` manquant sur `CallMetadataOptions`).
