# FINOPS ERP — GATE 9 : AUDIT POST-REMÉDIATION (SÉCURITÉ, FIRESTORE, COHÉRENCE FINANCIÈRE & INTÉGRATION)

**Date d'audit :** 2026-12-15  
**Référence auditée :** `FINOPS_WORKSPACE_SALES_FINANCE_REMEDIATION_REPORT.md` (Phases 1 à 8)  
**Mode d'exécution :** READ-ONLY STRICT — aucun fichier source, règle Firestore, index, test ou donnée de production n'a été modifié ; aucun commit, push ou déploiement n'a été exécuté.  
**Environnement :** `/app/applet` (dépôt sans `.git`, Node/Vite/Vitest, Firebase project `finopsht`).

---

## VERDICT GLOBAL OBLIGATOIRE

**`PARTIAL`**

### Justification du verdict
Les fondations backend et UI de la remédiation (Phases 1 à 8) sont réellement en place : les routes `/api/workspace/*` et `/api/payroll/tax-policy` existent dans `server.ts`, `LEDGER_WRITE` n'a **pas** été ouvert au rôle `EMPLOYEE`, les collections `expense_claims` et `workspace_settings_history` sont verrouillées côté écriture client dans `firestore.rules`, `WorkspacePayrollSimulator` sépare strictement `HTG`/`USD` et exclut les statuts invalides, `SubscriptionAccessControl` bloque les préfixes `workspace_ledger_tx` et `emp_ledger_transactions`, les 9 suites ciblées (120/120 tests) passent et le build Vite production (`compile_applet`) réussit.

Toutefois, **le système ne peut pas recevoir un `PASS` en l'état** en raison de plusieurs failles de sécurité, de contournements dans `firestore.rules` et d'anomalies de calcul financier vérifiés directement dans le code :
1. **Rupture de schéma critique ONA/OFATMA historique (`NaN` / `undefined`)** entre `WorkspaceOperationsAdminService.updatePayrollTaxGovernance` (`tax_config.history` stocke `onaEmployeeRate`/`ofatmaEmployeeRate`) et `resolveTaxRatesForDate` (`PayrollCalculationEngine.ts:201-209` lit `cnssRateEmployee`/`cnsRateEmployee`/`survivalFloorHTG`), combinée à l'absence de transmission de `payrollTaxHistory` dans `MyWorkspace.tsx:324-326`.
2. **Défaut OFATMA employeur incohérent (`0.02` vs `0.03`)** dans `WorkspaceOperationsAdminService.ts:1669` et `PayrollTaxConfigurationSection.tsx:94`.
3. **Failles majeures dans `firestore.rules`** : les collaborateurs (`EMPLOYEE`) peuvent toujours lire l'intégralité du Grand Livre (`ledger_transactions`), des fiches RH (`employees`, `employee_contracts`) et de la paie (`payroll_records`, `payrolls`, `payslips`, `salary_advances`) du tenant via SDK Client ; et les `OWNER`/`MANAGER` peuvent contourner les endpoints gouvernés en écrivant directement dans `businesses/{id}/payrollPolicies/*`, `business_settings/{id}` et `businesses/{id}/settings/*`.
4. **Faiblesse d'idempotence backend** : lorsque `x-idempotency-key` / `body.idempotencyKey` est omis, le backend génère un identifiant aléatoire (`generateId(...)`), annulant la protection anti-double soumission pour les appels sans clé explicite.
5. **Contournement de portée succursale pour `MANAGER`** (`WORKSPACE_SETTINGS_WRITE` classé en `businessLevelOps` dans `BackendAuthorizationService.ts:356`) et maintien de l'heuristique cassée `dayOfMonth <= 15` dans `MyWorkspace.tsx:796-821`.
6. **4 index ajoutés dans `firestore.indexes.json:443-475` inutilisés** par les requêtes réelles (qui chargent tout le tenant par `business_id` et filtrent/trient en mémoire).

---

## CONTRÔLE A — VÉRIFICATION DES 8 PHASES (RAPPORT VS CODE RÉEL)

| Phase | Domaine | Verdict réel | Preuves dans le code | Écarts constatés |
|---|---|---|---|---|
| **Phase 1** | Paramètres administratifs (`sales_enabled`, `services_enabled`, `expense_claims_enabled`) | **PARTIAL** | `src/types/workspace.ts:1-60`, `src/domains/workspace/workspaceSettingsPolicy.ts:88-176`, `WorkspaceOperationsAdminService.ts:487-667`, `WorkspaceControlsSection.tsx:1-648`, `BusinessAdministrationCenter.tsx:24,62,88,266`, `server.ts:3547-3565`. | `WORKSPACE_SETTINGS_WRITE` est exempté de `assertBranchScope` pour `MANAGER` (`BackendAuthorizationService.ts:356`) ; un `MANAGER` de succursale peut modifier la config `GLOBAL` ou d'autres succursales. Écriture directe `business_settings`/`settings` toujours ouverte dans `firestore.rules:902-965`. |
| **Phase 2** | Boutons & Modal « Nouvelle transaction » | **PASS** | `MySalesAndExpensesSection.tsx:1004-1033` (2 boutons distincts), `:1511-1665` (modal unique `txMode`: `"SALE" \| "SERVICE"`), `operationalProfilePolicy.ts:285-350,625-673`, `workspaceSettingsPolicy.ts:183-274`, `WorkspaceOperationsAdminService.ts:738-758`. | `txIdemKey` conserve le préfixe `ws_sale_` si l'utilisateur bascule d'onglet dans la modale et n'est pas réinitialisé en cas d'échec puis modification du formulaire (`IDEMPOTENCY_PAYLOAD_MISMATCH`). |
| **Phase 3** | Workflow réel Notes de frais (`expense_claims`) | **PASS** (avec réserves mineures) | `WorkspaceOperationsAdminService.ts:1066-1607`, `server.ts:3608-3705`, `firestore.rules:2389-2411`, `MySalesAndExpensesSection.tsx:744-840,1245-1335,1668-1905`. Statuts `DRAFT` → `PENDING` → `APPROVED` / `REJECTED` → `POSTED`. `AUDITOR` bloqué (`68, 224-228`). Maker-Checker serveur sur `decideExpenseClaim` et `postExpenseClaimToLedger`. | En UI (`MySalesAndExpensesSection.tsx:812`), `settlementMode` est codé en dur à `"PAYABLE"` (`2100`) ; aucun choix `CASH`/`BANK`. `postExpenseClaimToLedger` vérifie le Maker-Checker contre le créateur, pas contre l'approbateur (le même manager peut approuver puis poster). |
| **Phase 4** | Correction HTTP 403 & Isolation Firestore | **PARTIAL** | `BackendAuthorizationService.ts:51-57` (`LEDGER_WRITE` inchangé pour `EMPLOYEE`), `SubscriptionAccessControl.ts:14-60` (blocage `workspace_ledger_tx` et `emp_ledger_transactions` avec normalisation `/`/`:`), `MyWorkspace.tsx:287-335` (chargement via `GET /api/workspace/context`). | **Non résolu dans `firestore.rules`** : `ledger_transactions:1414-1418` et les collections paie/RH autorisent toujours `get`/`list` par `EMPLOYEE` via SDK Client. `DashboardShell.tsx:609-624` injecte toujours les tableaux complets du tenant dans `MyWorkspace`. |
| **Phase 5** | Simulation unifiée (`WorkspacePayrollSimulator`) | **PARTIAL** | `src/services/payroll/WorkspacePayrollSimulator.ts:1-874` réutilise `CommissionEngine.resolveCommissionRate`, `TaxPolicyEngine`, `resolveTaxRatesForDate`. Séparation `HTG`/`USD` (`CurrencyBreakdown`), exclusion `REVERSED`/`CANCELLED`/`CANCELED`/`VOID`/`PENDING`/`REJECTED`/`DRAFT` (`:282-304`), états `ESTIMATION_EN_COURS` / `CALCULE_MOTEUR_PAIE` / `PAIE_CLOTUREE`. | Rupture de schéma `tax_config.history` vs `resolveTaxRatesForDate` (`PayrollCalculationEngine.ts:201-209`) ; `MyWorkspace.tsx:324-326` ne passe pas `payrollTaxHistory` au simulateur ; écarts résiduels avec `PayrollService.ts` (`HTG`/`USD`, `historical_commission_rates`, `CANCELED`/`DRAFT`). |
| **Phase 6** | Gouvernance indépendante ONA / OFATMA | **PARTIAL** | `src/types/payrollPolicy.ts:24-40`, `TaxPolicyEngine.ts:62-215`, `PayrollPolicyResolver.ts:83-130`, `PayrollTaxConfigurationSection.tsx:1-654`, `WorkspaceOperationsAdminService.ts:1613-1967` (`businesses/{id}/payrollPolicies`, `CLOSED_PAYROLL_HISTORY_IMMUTABLE`), `server.ts:3707-3747`. | Défaut `ofatmaEmployerRate` à `0.02` au lieu de `0.03` (`WorkspaceOperationsAdminService.ts:1669` & `PayrollTaxConfigurationSection.tsx:94`). Rupture de clés dans `tax_config.history` (`:1868-1882`). `firestore.rules:942-951` autorise l'écriture client directe dans `payrollPolicies`. `cycleEndsOnOrAfter` (`:202-215`) ne vérifie que `payroll_cycles`, pas `payroll_records`. |
| **Phase 7** | Qualité, Persistance & Ergonomie | **PARTIAL** | `LedgerRepository.ts:46-57,315-350` conserve `employee_email`, `payment_method`, `paymentMethod`, `transactionKind`. `getHaitiLocalDate()` (`workspaceSettingsPolicy.ts:276-296`). Filtres type/devise/statut/période/recherche + pagination (`MySalesAndExpensesSection.tsx:167-180,450-560`). | L'heuristique `dayOfMonth <= 15` / `>= 16` **n'a pas été supprimée** de `MyWorkspace.tsx:796-821` (elle n'a été retirée que dans `MySalesAndExpensesSection.tsx:333-398`). Le fallback `"BIZ_MAIN"` reste présent dans `MyWorkspace.tsx:306,745`, et le fallback `"main"` dans `WorkspaceOperationsAdminService.ts:735`. |
| **Phase 8** | Tests automatisés, Build & Validation | **PARTIAL** | Les 9 suites ciblées passent (`120/120` tests), `compile_applet` réussit, `VercelWifFirebaseAdmin.test.ts(204,61)` (`TS2345`) confirmé pré-existant. | Aucun test d'intégration émulateur Firestore exécutable (Java absent, `ECONNREFUSED 127.0.0.1:8088`). Des suites pré-existantes (`PayrollAdversarialValidation` C2, `PhaseD3`, `PostENG05`, `PayrollExportIntegrityP0A`, etc.) échouent, et `npx vitest run` global expire (>900s). |

---

## CONTRÔLE B — SÉCURITÉ BACKEND

### B.1 Inventaire et contrôle des endpoints ajoutés

Toutes les routes ci-dessous sont enregistrées dans `server.ts:3521-3760` derrière `authenticateToken` (`src/modules/workflow/approval/serverAuthMiddleware.ts:353-560`) et `resolveServerRouteTenant` (`server.ts:495-565`).

| Endpoint (`server.ts`) | Opération RBAC (`BackendAuthorizationService`) | Rôles autorisés (`BackendAuthorizationService.ts:62-97`) | Contrôle tenant / branche / identité | Faiblesse détectée |
|---|---|---|---|---|
| `GET /api/workspace/context` (`:3521`) | `LEDGER_READ` (`WorkspaceOperationsAdminService.ts:375`) | Tous rôles tenant actifs (dont `EMPLOYEE`) | `resolveServerRouteTenant` + `resolveActorContext` (employé résolu par `firebase_uid`/`uid`/`email` côté serveur, sans confiance au query param). | Retourne uniquement les transactions de l'employé pour `EMPLOYEE`, mais lit **toutes** les écritures/notes du tenant en mémoire puis filtre. |
| `GET /api/workspace/transactions` (`:3534`) | `LEDGER_READ` (`:462`) | Tous rôles tenant actifs | Idem (`:456-484`). | Idem (charge tout le tenant par `business_id`). |
| `PUT /api/workspace/settings` (`:3547`) | `WORKSPACE_SETTINGS_WRITE` (`:90-95`) | `SUPER_ADMIN`, `OWNER`, `ADMIN`, `OWNER_ADMIN`, `MANAGER` | `FinancialTransactionContext` + `assertNoForbiddenClientKeys` (`:52-69`) + écriture atomique `workspace_settings_history`. | **FAILLE HAUTE :** `WORKSPACE_SETTINGS_WRITE` est dans `businessLevelOps` (`BackendAuthorizationService.ts:356`), donc un `MANAGER` limité à une succursale peut modifier le scope `GLOBAL` ou les exceptions d'autres succursales. Si `idempotencyKey` absent → `generateId` aléatoire (`:510`). |
| `POST /api/workspace/sales` (`:3567`) | `WORKSPACE_COMMERCIAL_SALE` (`:76-81`) | `SUPER_ADMIN`, `OWNER`, `ADMIN`, `OWNER_ADMIN`, `MANAGER`, `SUPERVISOR`, `EMPLOYEE` | Serveur force `employeeId = resolvedEmployee.id`, `employeeUid = auth.uid`, `status = "POSTED"`, date Haïti/validée, `AccountingValidator`, période comptable ouverte, cycle paie non clôturé. | **FAILLE MOYENNE :** Si `idempotencyKey` omis → `generateId("idem_ws_sale")` (`:800`). Fallback `branchId = ctx.branchId || body.branchId || "main"` (`:735`). Pré-lecture hors transaction (`readBusinessSettingsDoc` `:733`, `commission_plans` `:826`). |
| `GET /api/workspace/expense-claims` (`:3594`) | `LEDGER_READ` (`:1039`) | Tous rôles tenant actifs | Pour `EMPLOYEE`/`TELLER`/`SUPERVISOR`, restreint à ses propres notes (`:1049-1057`). | Pas d'indexation directe par `employeeId` en requête Firestore. |
| `POST /api/workspace/expense-claims` (`:3608`) | `WORKSPACE_EXPENSE_CLAIM` (`:82-87`) | Tous sauf `AUDITOR` (bloqué explicitement `:68`) | `employeeId` résolu serveur ; anti-usurpation si `body.employeeId` différent (`:1129-1135`) ; toggle `expense_claims_enabled` vérifié (`:1110-1127`). Statut forcé `DRAFT` ou `PENDING`. | Si `idempotencyKey` omis → `generateId("idem_exp_create")` (`:1089`). |
| `POST /api/workspace/expense-claims/:claimId/submit` (`:3629`) | `WORKSPACE_EXPENSE_CLAIM` (`:1214`) | Auteur uniquement (`:1244-1249`) + `AUDITOR` bloqué | Vérifie statut `DRAFT` (`:1252-1257`) et toggle `expense_claims_enabled`. | Si `idempotencyKey` omis → `generateId("idem_exp_submit")` (`:1198`). |
| `POST /api/workspace/expense-claims/:claimId/decision` (`:3655`) | `WORKSPACE_EXPENSE_DECISION` (`:88-90`) | `SUPER_ADMIN`, `OWNER`, `ADMIN`, `OWNER_ADMIN`, `MANAGER`, `ACCOUNTANT`, `FINANCE` | Vérifie `status === "PENDING"`, motif obligatoire (`:1310-1313`), et **Maker-Checker** (`initiatorUid` passé à `BackendAuthorizationService.authorize`, `:1338-1350`). | Si `idempotencyKey` omis → `generateId("idem_exp_decision")` (`:1315`). |
| `POST /api/workspace/expense-claims/:claimId/post` (`:3681`) | `WORKSPACE_EXPENSE_DECISION` (`:1441`) | Idem ci-dessus | Vérifie `status === "APPROVED"` (bloque double posting), période comptable non `CLOSED` (`:1479-1487`), Maker-Checker vs créateur (`:1458-1469`), partie double via `AccountingValidator` (`6000` / `1000\|1010\|2100`). | Maker-Checker comparé au créateur (`createdByUid || employeeUid`), pas à `decidedByUid` (approbateur peut poster). Si `idempotencyKey` omis → `generateId("idem_exp_post")` (`:1423`). |
| `GET /api/payroll/tax-policy` (`:3707`) | `LEDGER_READ` (`:1620`) | Tous rôles tenant actifs | `resolveServerRouteTenant` + `BackendAuthorizationService.authorize`. | Retourne le snapshot courant + historique `businesses/{id}/payrollPolicies`. |
| `PUT /api/payroll/tax-policy` (`:3721`) | `PAYROLL_TAX_POLICY_WRITE` (`:96-99`) | `SUPER_ADMIN`, `OWNER`, `ADMIN`, `OWNER_ADMIN` (`MANAGER` exclu) | Vérifie `CLOSED_PAYROLL_HISTORY_IMMUTABLE` sur `payroll_cycles` (`:1737-1743`), versionne `ACTIVE` → `SUPERSEDED`. | Si `idempotencyKey` omis → `generateId("idem_tax_policy")` (`:1671`). Ne bloque pas l'écriture si seul `payroll_records` (sans `payroll_cycles`) existe, ni les chevauchements entre versions ultérieures. |

### B.2 Synthèse des vérifications de sécurité backend
- **Authentification & anti-usurpation :** `authenticateToken` (`serverAuthMiddleware.ts:353-560`) valide le JWT Firebase et croise les claims avec `users/{uid}` (bloquant les conflits `TENANT_MISMATCH`, `BRANCH_MISMATCH`, `FORBIDDEN_ROLE_ESCALATION`, `ACCOUNT_SUSPENDED`). `assertNoForbiddenClientKeys` (`WorkspaceOperationsAdminService.ts:52-69`) rejette `role`, `signerId`, `status`, `isImmutable`, `createdAt`, etc. Dans `createWorkspaceCommercialTransaction` (`:868-878`) et `createExpenseClaim` (`:1129-1135`), tout `employeeId` transmis par un `EMPLOYEE` qui ne correspond pas à son identité résolue déclenche `403 EMPLOYEE_IDENTITY_SPOOFING_FORBIDDEN`.
- **Non-ouverture de `LEDGER_WRITE` à `EMPLOYEE` :** Confirmé dans `BackendAuthorizationService.ts:51-57` (`LEDGER_WRITE_ROLES` = `SUPER_ADMIN`, `OWNER`, `ADMIN`, `OWNER_ADMIN`, `MANAGER`, `ACCOUNTANT` uniquement). `EMPLOYEE` passe exclusivement par `WORKSPACE_COMMERCIAL_SALE` qui interdit les débits/crédits arbitraires (comptes forcés serveur : `4100` pour `SALE`, `4000` pour `SERVICE`, `1000`/`1010`/`1020`/`1030` selon mode de paiement, `:885-902`).
- **Toggles administratifs côté serveur :** `sales_enabled`, `services_enabled` et `expense_claims_enabled` sont réévalués côté serveur (`createWorkspaceCommercialTransaction:738-758`, `createExpenseClaim:1110-1127`, `submitExpenseClaim:1232-1241`).
- **Idempotence (point critique) :** `FinancialTransactionContext.execute` + `PersistentIdempotencyService.evaluateInTransaction` fonctionnent correctement **lorsqu'une clé est fournie** (`resolveIdempotencyKey`, `server.ts:2803-2814`). Cependant, `WorkspaceOperationsAdminService` remplace toute clé manquante par `generateId(...)` (`Date.now()` + hex aléatoire) sur **tous** les endpoints `/api/workspace/*` et `/api/payroll/tax-policy`, ce qui neutralise l'idempotence serveur si un client ou retry HTTP omet l'en-tête `x-idempotency-key`. De plus, dans `MySalesAndExpensesSection.tsx:587`, `txIdemKey` n'est pas renouvelé après un échec si l'utilisateur corrige le formulaire et resoumet (risque de `409 IDEMPOTENCY_PAYLOAD_MISMATCH`).

---

## CONTRÔLE C — RÈGLES FIRESTORE (`firestore.rules`)

### C.1 Nouvelles règles ajoutées par la remédiation
- **`/expense_claims/{claimId}` (`firestore.rules:2389-2411`) :**
  - `allow create, update, delete: if false;` → Écriture strictement Admin SDK. **CONFORME.**
  - `allow get, list:` autorise `isSuperAdmin()`, `isTenantFinanceOrManager(bizId)`, et en lecture scopée par tenant : `AUDITOR`, ou l'auteur/bénéficiaire (`resource.data.createdByUid == request.auth.uid || resource.data.employeeUid == request.auth.uid`). **CONFORME** (un collaborateur ne peut pas lister les notes de frais de ses collègues).
- **`/workspace_settings_history/{logId}` (`firestore.rules:2413-2417`) :**
  - `allow create, update, delete: if false;` → Écriture strictement Admin SDK. **CONFORME.**
  - `allow get, list:` restreint à `isSuperAdmin()` ou `isTenantAdminOrManager(bizId)`. **CONFORME** (les collaborateurs non-managers n'y ont pas accès).

### C.2 Failles et contournements persistants dans `firestore.rules` (Critiques pour Gate 9)
1. **CRITIQUE — Lecture générale du Grand Livre (`ledger_transactions`) toujours ouverte à `EMPLOYEE` (`firestore.rules:1414-1418`) :**
   ```
   match /ledger_transactions/{txId} {
     allow get: if isAuthenticated() && (isSuperAdmin() || (resource != null && isTenantScoped(getBusinessId(resource.data))));
     allow list: if isAuthenticated() && (isSuperAdmin() || isTenantScoped(getBusinessId(resource.data)));
     allow create, update, delete: if false;
   }
   ```
   Bien que `MyWorkspace.tsx` ait migré vers `/api/workspace/context` et que `SubscriptionAccessControl` bloque le listener client, **les règles Firestore autorisent toujours n'importe quel `EMPLOYEE` authentifié à exécuter `getDocs(collection(db, "ledger_transactions"))` via SDK Client** et à lire toutes les ventes, salaires, avances et écritures comptables de toute l'entreprise (y compris des collègues et dirigeants). *Nota : `P025FirestoreFinancialRules.test.ts:18-19` teste explicitement cette règle permissive actuelle.*

2. **CRITIQUE — Absence d'isolation des données personnelles RH et documents de paie (`firestore.rules`) :**
   - `employees/{empId}` (`:1065-1089`) : `allow get` et `allow list` autorisent `isTenantScoped(getBusinessId(resource.data))` → un `EMPLOYEE` peut lister tous les salaires de base, téléphones, e-mails et profils de ses collègues.
   - `employee_contracts/{contractId}` (`:1545-1562`) : `allow get, list` via `isTenantScoped(...)` ET `allow write` inclut `isTenantScoped(getBusinessId(request.resource.data))` (`:1562`) ! Un simple collaborateur pourrait même modifier/créer des contrats côté client si `SubscriptionAccessControl` n'est pas utilisé !
   - `payroll_records/{recordId}` (`:1704-1705`), `payrolls/{payrollId}` (`:1722-1724`), `payslips/{id}` (`:1827-1849`), `payroll_cycles/{cycleId}` (`:1779-1794`), `salary_advances/{id}` (`:1973-1977`), `payroll_bonuses/{id}` (`:1967-1971`), `payroll_deductions/{id}` (`:1961-1965`) : tous autorisent `get`/`list` à tout `isTenantScoped(...)` (y compris `EMPLOYEE`). Pire : `payroll_cycles` (`:1782-1793`) et `payslips` (`:1842-1848`) autorisent `isTenantScoped(...)` en écriture client hors statuts clôturés.

3. **CRITIQUE — Contournement direct des endpoints backend gouvernés (`/api/workspace/settings` et `/api/payroll/tax-policy`) :**
   - `businesses/{businessId}/{subcollection}/{document=**}` (`firestore.rules:942-951`) exclut `settings`, `features`, `subscriptions`, `entitlements`, `employees`, `payroll_cycles` mais **n'exclut PAS `payrollPolicies`**. Un `OWNER` ou `MANAGER` peut donc écrire directement dans `businesses/{businessId}/payrollPolicies/*` via SDK Client, contournant l'exclusion de `MANAGER` (`PAYROLL_TAX_POLICY_WRITE`) et le verrou `CLOSED_PAYROLL_HISTORY_IMMUTABLE`.
   - `business_settings/{businessId}` (`:954-965`) et `businesses/{businessId}/settings/{settingId}` (`:902-922`) permettent à `isTenantAdminOrManager(businessId)` d'écrire directement côté client tant qu'aucune clé `features`/`subscription`/`plan`/`tier`/`entitlements` n'est touchée. Un `OWNER` ou `MANAGER` peut ainsi modifier `workspace_controls` sans passer par `PUT /api/workspace/settings` (zéro trace dans `workspace_settings_history`), et un **`MANAGER`** peut écraser `tax_config` / `payroll_policies` en contournant l'interdiction stricte de `PUT /api/payroll/tax-policy`.

---

## CONTRÔLE D — INDEX FIRESTORE (`firestore.indexes.json`)

Les 4 index ajoutés aux lignes `443-475` de `firestore.indexes.json` ont été confrontés aux requêtes réelles du backend et du frontend :

| Index ajouté (`firestore.indexes.json`) | Requête réelle dans le code | Statut d'utilisation | Risque / Observation |
|---|---|---|---|
| `expense_claims` : `(business_id ASC, createdAt DESC)` (`:443-449`) | `WorkspaceOperationsAdminService.ts:399-400` et `:1041` exécutent uniquement `.where("business_id", "==", targetBusinessId)` puis trient par `createdAt` en JS (`:431`, `:1058`). | **NON UTILISÉ** | Sans `.orderBy("createdAt", "desc")`, cet index composite n'est jamais sollicité ; à fort volume, le chargement complet en mémoire dégradera les performances. |
| `expense_claims` : `(business_id ASC, employeeId ASC, createdAt DESC)` (`:451-458`) | Aucune requête Firestore ne filtre par `employeeId` ni ne trie par `createdAt` (`:425-431` et `:1049-1057` filtrent en mémoire). | **NON UTILISÉ** | Utile pour une future optimisation ciblée par employé, mais inutile en l'état. |
| `workspace_settings_history` : `(business_id ASC, changedAt DESC)` (`:460-466`) | `WorkspaceOperationsAdminService.ts:401-403` exécute `.where("business_id", "==", targetBusinessId)` puis `.sort(...)` en JS (`:434-436`). | **NON UTILISÉ** | Aucune limite ni `orderBy("changedAt", "desc")` dans la requête Admin SDK. |
| `ledger_transactions` : `(business_id ASC, employeeId ASC, date DESC)` (`:468-475`) | `WorkspaceOperationsAdminService.ts:393-395` et `:471-474` exécutent `.where("business_id", "==", targetBusinessId)` sur **toute** la collection puis filtrent en mémoire (`:410-424`, `:476-480`). `LedgerRepository.ts` ne requête pas par `employeeId` non plus. | **NON UTILISÉ** | Raison d'architecture : la résolution multi-clés (`employeeId`, `employee_id`, `employeeUid`, `signerId`, `createdBy`) empêche une clause `== employeeId` unique, mais cela signifie que l'index est inutilisé et que chaque ouverture de `/workspace` lit **toutes** les écritures `ledger_transactions` du tenant côté serveur ! |

- **Note sur les autres index :** `LedgerRepository.listByBusinessPaginated` (`src/repositories/LedgerRepository.ts:255-278`) combine `business_id` + `branchId`/`departmentId`/`debit_account`/`credit_account` + `date` ; ces index existent déjà dans `firestore.indexes.json:63-132,324-331`. Aucune requête existante n'est cassée par les 4 ajouts, mais ces 4 index sont aujourd'hui purement préventifs et n'apportent aucun gain tant que `WorkspaceOperationsAdminService` charge l'intégralité des collections par `business_id`.

---

## CONTRÔLE E — COHÉRENCE FINANCIÈRE & PAIE

### E.1 Points validés
- **Séparation `HTG` / `USD` dans le simulateur :** `WorkspacePayrollSimulator.ts:306-315, 559-610` regroupe strictement les ventes et commissions dans `salesByCurrency` (`HTG` et `USD`) sans aucune agrégation 1:1. `MySalesAndExpensesSection.tsx:221-225, 1135-1190` affiche des blocs distincts par devise active.
- **Attribution commerciale et exclusions :** `WorkspacePayrollSimulator.ts:282-304` exclut `REVERSED`, `CANCELLED`, `CANCELED`, `VOID`, `PENDING`, `REJECTED`, `DRAFT` et distingue `SALE` (`4100`) vs `SERVICE` (`4000`) sans contaminer le chiffre d'affaires avec des écritures de paie ou des notes de frais (`EXPENSE`).
- **Taux historiques de commission :** `WorkspacePayrollSimulator.ts:569-573` résout `CommissionEngine.resolveCommissionRate(employee, contract, txDate)` à la date de chaque transaction.
- **Séparation part employé / part employeur & notes de frais :** `WorkspacePayrollSimulator.ts:750-820` calcule séparément `onaEmployee`/`ofatmaEmployee` (déduits du net) et `onaEmployer`/`ofatmaEmployer` (charges patronales exclues du net salarié), et maintient `approvedExpensesReimbursement` hors base imposable (`grossPay`), restitué uniquement dans `totalWithApprovedExpenses` (`:825-830`).
- **Workflow `expense_claims` :** Isolé de `ledger_transactions` pendant `DRAFT`/`PENDING`/`APPROVED`/`REJECTED` ; n'écrit dans `ledger_transactions` qu'au passage atomique `APPROVED` → `POSTED` (`DR 6000` / `CR 1000|1010|2100`).

### E.2 Anomalies financières critiques / hautes identifiées
1. **[P0 CRITIQUE] Rupture de schéma `tax_config.history` vs `resolveTaxRatesForDate` :**
   - `WorkspaceOperationsAdminService.ts:1867-1884` enregistre chaque entrée de `tax_config.history` avec les champs **`onaEmployeeRate`, `onaEmployerRate`, `ofatmaEmployeeRate`, `ofatmaEmployerRate`**.
   - `PayrollCalculationEngine.ts:198-209` (`resolveTaxRatesForDate`) lit sur l'entrée correspondante **`match.cnssRateEmployee`, `match.cnssRateEmployer`, `match.cnsRateEmployee`, `match.cnsRateEmployer`, `match.survivalFloorHTG`**.
   - **Conséquence :** Dès qu'un historique créé via `PUT /api/payroll/tax-policy` correspond à la date `periodStart` passée à `resolveTaxRatesForDate`, tous les taux retournés valent **`undefined`**, provoquant des calculs **`NaN`** dans `WorkspacePayrollSimulator` et dans tout moteur utilisant `resolveTaxRatesForDate(tax_config, date)`.
2. **[P0 CRITIQUE] Absence d'historique fiscal dans `MyWorkspace` :**
   - `/api/workspace/context` retourne `payrollTaxPolicy` (`currentPolicy`, soit la dernière politique `ACTIVE`) et `payrollTaxHistory` séparément (`WorkspaceOperationsAdminService.ts:442-450`).
   - `MyWorkspace.tsx:324-326` ne conserve que `ctxRes.payrollTaxPolicy` et ignore `ctxRes.payrollTaxHistory`. Lorsqu'un collaborateur sélectionne un cycle passé ouvert dans le simulateur, `WorkspacePayrollSimulator` applique les taux actuels et **non** la politique effective à la date du cycle.
3. **[P1 HAUTE] Taux OFATMA employeur par défaut incohérent (`0.02` vs `0.03`) :**
   - `WorkspaceOperationsAdminService.ts:1669` et `PayrollTaxConfigurationSection.tsx:94` utilisent `0.02` (2%) comme valeur par défaut de `ofatmaEmployerRate`, alors que `TaxPolicyEngine.ts`, `PayrollPolicyResolver.ts` et `PayrollCalculationEngine.ts` utilisent **`0.03`** (3%, taux statutaire Haïti).
   - De plus, dans `WorkspaceOperationsAdminService.ts:1908`, `payroll.enable_social_taxes` vaut `masterEnabled && (onaEnabled || ofatmaEnabled)` : si ONA et OFATMA sont tous deux désactivés alors que `masterEnabled = true`, `enable_social_taxes` devient `false`, ce qui fait réapparaître le switch maître à `false` au rechargement (`getPayrollTaxGovernance:1625`).
4. **[P1 HAUTE] Divergence persistante `MyWorkspace.tsx` vs `MySalesAndExpensesSection.tsx` :**
   - `MyWorkspace.tsx:796-821` conserve **toujours** l'heuristique `dayOfMonth <= 15` / `dayOfMonth >= 16` et n'exclut que `REVERSED`/`CANCELLED`/`VOID` (`:832`, oubliant `PENDING`/`REJECTED`/`DRAFT`), alors que le rapport de remédiation affirme en Phase 7 que cette heuristique a été supprimée.
   - Par ailleurs, `DashboardShell.tsx:621` transmet encore tout `ledgerTransactions` du tenant à `MyWorkspace`.
5. **[P1 HAUTE] Écarts résiduels `PayrollService.ts` vs `WorkspacePayrollSimulator.ts` :**
   - `PayrollService.ts:500-522` additionne les ventes de `empSalesTxs` **sans séparation `HTG`/`USD`**, n'applique qu'un seul taux `emp.commission_rate` au lieu de `historical_commission_rates` par date de transaction, n'exclut pas `CANCELED` et `DRAFT` (`:490-493`), et accepte `(tx as any).category === "SALE"` au singulier (`:496`) alors que le nouveau flux écrit `"SALES"`.
   - `WorkspacePayrollSimulator.ts:575-580` lit `(tx as any).commission` et ignore `commission_amount` / `metadata.commissionSnapshot.commissionAmount` stockés par `POST /api/workspace/sales`, pouvant créer un écart avec le tableau des transactions (`MySalesAndExpensesSection.tsx:439`) en présence d'un `CommissionPlan`.
   - Pour les fiches clôturées (`PAIE_CLOTUREE`), `WorkspacePayrollSimulator.ts:499-507` déduit `onaEnabled`/`ofatmaEnabled` par `sealedOnaEmp + sealedOnaEmpr > 0` et recalcule les taux par division (`round2((sealedOnaEmp / sealedGross) * 100) / 100`) au lieu de lire les drapeaux/taux enregistrés dans la fiche.

---

## CONTRÔLE F — NON-RÉGRESSION INTER-MODULES

| Module impacté | Statut | Constat vérifié |
|---|---|---|
| **Comptabilité / Grand Livre** | **PASS** (avec réserve règles) | `LEDGER_WRITE` non modifié (`BackendAuthorizationService.ts:51-57`). Les écritures `/api/workspace/sales` et `/api/workspace/expense-claims/:id/post` utilisent `FinancialTransactionContext` + `AccountingValidator` (partie double stricte, `accounting_periods` vérifié). Réserve : lecture `ledger_transactions` toujours ouverte à `EMPLOYEE` dans `firestore.rules`. |
| **Caisses / Tills** | **PASS** (hors échecs de tests pré-existants) | Aucune altération de `CashContainerAdminService`, `TillSessionAdminService` ni de `operationalProfilePolicy.ts` (`teller` reste interdit de ventes/services commerciaux ; `vendeur`/`polyvalent` interdits de caisse). Note : 4 suites `cash` unitaires (`Transfer*`, `PhaseD3*`) échouent en Node faute de mock `fetch` sur URL relative `/api/...`. |
| **RH / Contrats** | **PASS** (avec réserve règles) | `historical_commission_rates` et contrats lus correctement par `CommissionEngine` et `WorkspacePayrollSimulator`. Réserve : `firestore.rules:1562` laisse `employee_contracts` ouvert en écriture à `isTenantScoped`. |
| **Paie Q1 / Q2** | **ATTENTION (FAIL sur C2)** | `PayrollDeduplicationAndTax.test.ts`, `PayrollCalculationEngine.test.ts`, `PayrollPolicy*.test.ts` (12/14 fichiers, 181/185 tests) passent. Toutefois `PayrollAdversarialValidation.test.ts` échoue sur **C2** (`Salaried worker with 0 worked hours/pointages is automatically excluded` → retourne 1 fiche au lieu de 0, `PayrollService.ts:306-312` n'excluant que `isHourly`). |
| **Succursales / Branches** | **PARTIAL** | `WORKSPACE_SETTINGS_WRITE` en `businessLevelOps` (`BackendAuthorizationService.ts:356`) permet à un `MANAGER` de succursale d'altérer les règles d'autres succursales ou globales. Fallback `"main"` persistant dans `WorkspaceOperationsAdminService.ts:735`. |
| **RBAC / Profils opérationnels** | **PASS** | `SettingsRbacAndGovernance.test.ts`, `RbacStep4OperationalProfileEnforcement.test.ts`, `OperationalProfileWorkflow.test.ts`, `P028FinalRBACIntegrity.test.ts` passent intégralement. |
| **Analytics / Dashboards** | **PASS** | Les 7 suites Analytics / Ratios / KPI (`59/59` tests) et `MetricsCardsWorkspaceSync.test.tsx` (`6/6` tests) passent sans régression. |

---

## CONTRÔLE G — VALIDATION & PREUVES D'EXÉCUTION (EXÉCUTÉES EN LECTURE SEULE)

1. **Suite ciblée de remédiation (9 fichiers — commande du rapport) :**
   - Commande : `npx vitest run src/tests/unit/workspace/WorkspaceRemediation.test.ts src/tests/unit/TaxPolicyEngine.test.ts src/tests/unit/security/P021BackendLedgerWrites.test.ts src/tests/unit/security/P025FirestoreFinancialRules.test.ts src/tests/unit/security/PhaseD4B24RulesHardening.test.ts src/tests/unit/security/SettingsRbacAndGovernance.test.ts src/tests/unit/security/RbacStep4OperationalProfileEnforcement.test.ts src/tests/unit/cash/OperationalProfileWorkflow.test.ts src/tests/unit/employee/MetricsCardsWorkspaceSync.test.tsx`
   - Résultat observé : **`Test Files 9 passed (9)` | `Tests 120 passed (120)`** (13.77s).

2. **Suites complémentaires par domaine (vérification de non-régression) :**
   - `workspace + employee + CommissionEngine + TaxPolicyEngine` : **`4 passed (4)` | `33 passed (33)`**.
   - `Analytics* + ExecutiveKPIFilterIntegrity + FinancialRatio* + CfoProfitVsCashFlowRemediation + LedgerReversal + ZeroOrphanLedgerRemediation + PermissionService` (7 fichiers exécutés lors de la passe Analytics/Ledger) : **`7 passed (7)`** (Analytics/KPI/Ratios/Ledger = `59 passed` sur les 6 fichiers Analytics/Ledger ; `PermissionService` également exécuté).
   - `Payroll*` (14 fichiers cœur paie) : **`12 passed, 2 failed (14)` | `181 passed, 4 failed (185)`** — échecs sur `CompletePayrollReversalIntegrityENG05.test.ts` (3 tests : `Authentification requise` dans `PayrollRepository.reverseCycleBackend`) et `PayrollAdversarialValidation.test.ts` (1 test **C2** : salarié 0h non exclu). Avec `PayrollExportIntegrityP0A.test.ts` et `PostENG05RecoveryIntegrity.test.ts` (16 fichiers) : **`12 passed, 4 failed (16)` | `195 passed, 21 failed (216)`**.
   - `src/tests/unit/security` (52 fichiers) : **`49 passed, 3 failed (52)` | `652 passed, 12 failed (664)`** — les 12 tests en échec dans `PhaseD3TillClosureSecurityAndIntegrity.test.ts` sont dus à `ERR_INVALID_URL` (`Failed to parse URL from /api/cash/sessions/close` en environnement Node sans `fetch` mocké). Les 10 suites RBAC/P0 clés (`P021`, `P025`, `PhaseD4B24`, `SettingsRbacAndGovernance`, `RbacStep1..4`, `P028`, `P0ApiFirestoreRemediation`) passent à **`10 passed (10)` | `172 passed (172)`**.
   - `src/tests/unit/cash` (27 fichiers) : **`23 passed, 4 failed (27)` | `220 passed, 19 failed (239)`** — échecs dus à `Failed to parse URL from /api/transfers/*` (`safeFetchJson` sans serveur/mock).
   - Exécution globale `npx vitest run` (et `npx vitest run src/tests/unit` sur les 179 fichiers en une seule passe) : a dépassé le délai maximal RPC de 900s (timeout conteneur).

3. **Build de production (`compile_applet`) :**
   - Résultat observé : **`Build succeeded - the applet is compiled`**.

4. **TypeScript / Lint (`lint_applet` → `tsc --noEmit`) :**
   - Résultat observé : **exit code 2**, exactement **1 erreur** :
     `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts(204,61): error TS2345: Argument of type '{ service_url: string; }' is not assignable to parameter of type 'CallMetadataOptions'. Property 'method_name' is missing in type '{ service_url: string; }' but required in type 'CallMetadataOptions'.`
   - **Confirmation indépendante (`VercelWifFirebaseAdmin.test.ts:204-206`) :** Cette erreur est **100 % pré-existante et sans aucun lien** avec la remédiation Workspace / Ventes & Finances ; `0` erreur TS dans les fichiers créés ou modifiés par la remédiation.

5. **Tests émulateur / règles Firestore :**
   - `which java` : absent du conteneur (seul `/usr/local/bin/firebase` est installé).
   - `npx vitest run src/tests/integration/FirestoreRulesIntegrity.test.ts src/tests/integration/ModGov6PayloadBypassRemediation.test.ts` : **`1 passed (9 tests statiques), 1 failed (`ModGov6` : `connect ECONNREFUSED 127.0.0.1:8088`, 18 tests skippés)**. Les règles `firestore.rules` modifiées pour `expense_claims` et `workspace_settings_history` n'ont donc **pas** pu être exécutées contre un émulateur Firestore réel.

---

## INVENTAIRE DES FICHIERS EXAMINÉS

- Rapport & Contrats : `FINOPS_WORKSPACE_SALES_FINANCE_REMEDIATION_REPORT.md`, `FINOPS_WORKSPACE_SALES_FINANCE_AUDIT_REPORT.md`, `package.json`, `src/types/workspace.ts`, `src/types/payrollPolicy.ts`.
- Domaine Workspace & Sécurité Backend : `src/domains/workspace/workspaceSettingsPolicy.ts`, `src/domains/workspace/WorkspaceOperationsAdminService.ts`, `src/domains/rbac/operationalProfilePolicy.ts`, `src/domains/accounting/security/BackendAuthorizationService.ts`, `src/domains/accounting/security/FinancialTransactionContext.ts`, `src/domains/accounting/security/AccountingValidator.ts`, `src/domains/accounting/security/PersistentIdempotencyService.ts`, `src/modules/workflow/approval/serverAuthMiddleware.ts`, `server.ts`, `src/repositories/LedgerRepository.ts`, `src/services/security/SubscriptionAccessControl.ts`.
- Paie & Commissions : `src/services/CommissionEngine.ts`, `src/services/payroll/TaxPolicyEngine.ts`, `src/services/payroll/PayrollPolicyResolver.ts`, `src/services/payroll/WorkspacePayrollSimulator.ts`, `src/services/payroll/PayrollService.ts`, `src/components/payroll/services/PayrollCalculationEngine.ts`.
- Interface React : `src/components/DashboardShell.tsx`, `src/pages/employee/MyWorkspace.tsx`, `src/pages/employee/components/MySalesAndExpensesSection.tsx`, `src/components/admin/settings/BusinessAdministrationCenter.tsx`, `src/components/admin/settings/sections/WorkspaceControlsSection.tsx`, `src/components/admin/settings/sections/PayrollTaxConfigurationSection.tsx`.
- Firestore & Tests : `firestore.rules`, `firestore.indexes.json`, `src/tests/unit/workspace/WorkspaceRemediation.test.ts`, `src/tests/unit/security/P025FirestoreFinancialRules.test.ts`, `src/tests/unit/security/PhaseD4B24RulesHardening.test.ts`, `src/tests/unit/security/SettingsRbacAndGovernance.test.ts`, `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts`, `src/tests/unit/employee/MetricsCardsWorkspaceSync.test.tsx`, `src/tests/unit/PayrollAdversarialValidation.test.ts`.

---

## CHANGEMENTS FIRESTORE À VALIDER / DURCIR AVANT DÉPLOIEMENT

1. **Ne pas déployer `firestore.rules` en l'état** sans décider et corriger :
   - La restriction de lecture de `ledger_transactions`, `employees`, `employee_contracts`, `payroll_records`, `payrolls`, `payslips`, `salary_advances`, `payroll_bonuses`, `payroll_deductions` (aujourd'hui lisibles par tout `EMPLOYEE` du tenant ; `employee_contracts` et `payroll_cycles` étant même modifiables par `isTenantScoped`).
   - L'exclusion de `payrollPolicies` de la règle générique `businesses/{businessId}/{subcollection}/{document=**}` (`firestore.rules:942-951`), idéalement avec `allow write: if false;` (Admin SDK via `PUT /api/payroll/tax-policy`).
   - Le verrouillage des écritures client directes sur `workspace_controls`, `tax_config` et `payroll_policies` dans `business_settings/{businessId}` (`:954-965`) et `businesses/{businessId}/settings/{settingId}` (`:902-922`).
2. **Validation obligatoire sur émulateur Firestore réel** (avec JDK + `firebase emulators:exec`) pour `expense_claims`, `workspace_settings_history`, `payrollPolicies` et `ModGov6PayloadBypassRemediation.test.ts` avant mise en production.
3. **Décision sur `firestore.indexes.json:443-475` :** Soit exploiter ces 4 index via des requêtes serveur ciblées (`.orderBy(...)` / `.where("employeeId", "==", ...)`), soit éviter de maintenir des index inutilisés en production.

---

## TESTS MANQUANTS IDENTIFIÉS

1. **Tests émulateur Firestore** pour `expense_claims` (`CREATED_BY` vs collègue vs `AUDITOR` vs `MANAGER`/`OWNER`, blocage écriture client) et `workspace_settings_history` (refus lecture `EMPLOYEE`, refus écriture client).
2. **Test d'intégration `tax_config.history` + `resolveTaxRatesForDate` + `WorkspacePayrollSimulator`** : un scénario où `PUT /api/payroll/tax-policy` crée une nouvelle version puis `WorkspacePayrollSimulator` simule un cycle correspondant à cette entrée `history` (aurait immédiatement détecté le bug `undefined`/`NaN`).
3. **Tests négatifs de sécurité API manquants :**
   - Appel `POST /api/workspace/sales` ou `expense-claims` **sans** `x-idempotency-key` / `idempotencyKey` (rejet `400 MISSING_IDEMPOTENCY_KEY` attendu au lieu de création de doublon).
   - Tentative d'un `MANAGER` scopé sur une succursale `A` de modifier les paramètres `GLOBAL` ou une surcharge de la succursale `B` via `PUT /api/workspace/settings`.
   - Tentative de réutilisation d'une `txIdemKey` après modification du montant suite à une erreur UI dans `MySalesAndExpensesSection`.
   - Tentative d'un `MANAGER` d'approuver puis poster sa propre approbation (`postExpenseClaimToLedger` vs `decidedByUid`).
4. **Tests de cohérence `PayrollService.ts` vs `WorkspacePayrollSimulator.ts`** sur ventes multi-devises `HTG`/`USD`, taux de commission historiques, et statuts `CANCELED`/`DRAFT`.

---

## LISTE EXACTE DES CORRECTIFS REQUIS (NON APPLIQUÉS)

### Priorité P0 (Bloquants avant production / déploiement Firestore)
1. **Aligner le schéma `tax_config.history` et `resolveTaxRatesForDate`** : dans `WorkspaceOperationsAdminService.ts:1867-1884`, écrire également `cnssRateEmployee`, `cnssRateEmployer`, `cnsRateEmployee`, `cnsRateEmployer`, `survivalFloorHTG` (et supporter les alias `onaEmployeeRate` / `ofatmaEmployeeRate` dans `PayrollCalculationEngine.ts:201-209`).
2. **Propager `payrollTaxHistory` dans `/workspace`** : dans `MyWorkspace.tsx:324-326`, stocker `ctxRes.payrollTaxHistory` et le fusionner dans l'objet `taxConfig` transmis à `MySalesAndExpensesSection` / `WorkspacePayrollSimulator` pour que les cycles passés utilisent la politique en vigueur à `periodStart`.
3. **Durcir `firestore.rules` avant tout déploiement** :
   - Exclure `payrollPolicies` de `businesses/{businessId}/{subcollection}/{document=**}` (`:942-951`) et forcer `allow write: if false;` (Admin SDK uniquement via `/api/payroll/tax-policy`).
   - Empêcher l'écriture client directe de `workspace_controls`, `tax_config` et `payroll_policies` dans `business_settings/{businessId}` (`:954-965`) et `businesses/{businessId}/settings/{settingId}` (`:902-922`).
   - Restreindre la lecture `ledger_transactions` (`:1414-1418`), `employees` (`:1065-1089`), `employee_contracts` (`:1545-1562`), `payroll_records`, `payrolls`, `payslips`, `salary_advances` pour empêcher un `EMPLOYEE` de lister/lire les données d'autres collaborateurs (et corriger `allow write` sur `employee_contracts` et `payroll_cycles` qui inclut `isTenantScoped`).

### Priorité P1 (Sécurité, RBAC et Cohérence financière)
4. **Corriger le défaut OFATMA employeur (`0.02` → `0.03`)** dans `WorkspaceOperationsAdminService.ts:1669` et `PayrollTaxConfigurationSection.tsx:94`, et préserver `payroll.enable_social_taxes = masterEnabled` indépendamment de `onaEnabled || ofatmaEnabled` (`WorkspaceOperationsAdminService.ts:1908`).
5. **Exiger une clé d'idempotence explicite côté backend** sur les mutations financières (`POST /api/workspace/sales`, `POST /api/workspace/expense-claims`, `/submit`, `/decision`, `/post`) au lieu de générer un ID aléatoire (`generateId(...)`) quand la clé est absente ; réinitialiser `txIdemKey` / `expIdemKey` en UI après modification suite à un échec.
6. **Restreindre la portée succursale de `WORKSPACE_SETTINGS_WRITE`** : retirer `WORKSPACE_SETTINGS_WRITE` de `businessLevelOps` dans `BackendAuthorizationService.ts:356` pour les `MANAGER` scopés par succursale (n'autoriser que le `scopeType === "BRANCH"` ou `"EMPLOYEE"` de leurs succursales autorisées) et supprimer le fallback silencieux `|| "main"` / acceptation de `body.branchId` arbitraire dans `WorkspaceOperationsAdminService.ts:735`.
7. **Supprimer les reliquats dans `MyWorkspace.tsx` et aligner `PayrollService.ts`** :
   - Supprimer l'heuristique `dayOfMonth <= 15` / `>= 16`, ajouter l'exclusion `PENDING`/`REJECTED`/`DRAFT` et supprimer le fallback `"BIZ_MAIN"` dans `MyWorkspace.tsx:745,796-832` (et éviter d'injecter tout `ledgerTransactions` du tenant depuis `DashboardShell.tsx:621` pour `EMPLOYEE`).
   - Aligner `PayrollService.ts:490-522` sur `WorkspacePayrollSimulator` (séparation `HTG`/`USD`, `historical_commission_rates`, exclusion `CANCELED`/`DRAFT`, support `"SALES"`/`"SERVICE"`) et harmoniser la lecture de `commission_amount` dans `WorkspacePayrollSimulator.ts:575`.
   - Enquêter et corriger la régression / échec du test `C2` dans `PayrollAdversarialValidation.test.ts` (`PayrollService.ts:306-312`).

### Priorité P2 (Performance, Ergonomie & Qualité de validation)
8. **Aligner requêtes Firestore et index** : utiliser `.where("employeeId", "==", ...)` / `.orderBy(...)` dans `WorkspaceOperationsAdminService.ts` ou nettoyer les 4 index non utilisés de `firestore.indexes.json:443-475` afin d'éviter la lecture intégrale des collections tenant à chaque appel `/api/workspace/context`.
9. **Compléments UX & Maker-Checker** : empêcher le même approbateur de poster sa propre approbation (`postExpenseClaimToLedger` vs `decidedByUid`), exposer `CASH`/`BANK`/`PAYABLE` si autorisé lors du posting, remonter les erreurs réseau dans `WorkspaceControlsSection`, `PayrollTaxConfigurationSection` et `refreshClaimsOnly` au lieu de `catch {}` silencieux.
10. **Réparer le test pré-existant `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts:204`** (`method_name` sur `CallMetadataOptions`) et exécuter la suite émulateur Firestore dans un environnement disposant d'un JDK.
