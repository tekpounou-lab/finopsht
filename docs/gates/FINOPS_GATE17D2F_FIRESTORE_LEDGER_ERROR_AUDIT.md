# FINOPS ERP — GATE 17D.2F : AUDIT READ-ONLY DES ERREURS FIRESTORE & GRAND LIVRE EN PRODUCTION

**Date :** 2026-12-16  
**Mode :** STRICT READ-ONLY (aucun code, aucune règle Firestore, aucun index, aucune configuration et aucune donnée Production modifiés)  
**Commit Production vérifié :** `450a7eef5f5b5a141d6503b96f262a3a39351ba5` (`main`)  
**URL Production :** `https://finopsht.vercel.app`

---

## 1. Verdict général

**VERDICT : `FAILED` (ANOMALIES P1 CONFIRMÉES DANS LE CODE FRONTEND DÉPLOYÉ — DÉSALIGNEMENT RBAC `BusinessContext` / `SubscriptionAccessControl` / `CashConsole` vs `firestore.rules`)**

- **P0 (fuite de données ou compromission tenant) :** **AUCUNE** — les règles Firestore Production bloquent effectivement les lectures non autorisées.
- **P1 (défauts fonctionnels et incohérences RBAC confirmés dans le code) :** **3 causes racines distinctes démontrées**, expliquant intégralement les 6 groupes d'erreurs observés en Production :
  1. **Fail-open denylist dans `BusinessContext.tsx:272`** (`adminBusinessId = isEmployeeOnlyRole ? undefined : activeBusinessId`) qui monte des listeners tenant-wide sur `salary_advances`, `payroll_bonuses`, `payroll_deductions` et `invitations` pour des rôles non autorisés par `firestore.rules` (tous les caissiers, `DIRECTOR`, `HR_MANAGER`, rôle vide, et `ACCOUNTANT`/`AUDITOR`/`HR_PAYROLL` sur `invitations`).
  2. **Contradiction RBAC interne sur `ledger_transactions` (Grand Livre)** entre `canMountGlobalLedgerListener()` (`useRealtimeEnterpriseSync.ts:8–33`) + `firestore.rules:1556–1578` (qui autorisent les caissiers et `HR_PAYROLL`) et `SubscriptionAccessControl.ts:17` (qui les bloque avec `Missing capability "accounting.view"`), combinée au classement `UNKNOWN` dans `LedgerRepository.ts:205–216` qui affiche le bandeau générique **`"Erreur de chargement du Grand Livre"`** (`ConnectedFinanceLedger.tsx:86`).
  3. **Appel non gardé à `EmployeeRepository.listAll(businessId)`** depuis `CashConsole.tsx:826` et `CashManagementRepository.ts:351` pour des rôles (notamment caissiers, `DIRECTOR`, `HR_MANAGER`) n'ayant pas le droit `list` sur `employees` dans `firestore.rules:1216–1231`.

---

## 2. Résumé exécutif

Les six anomalies rapportées ne proviennent **pas** d'une régression de Gate 17D.2E (`450a7eef`) ni d'un index manquant sur `ledger_transactions`, mais d'un **désalignement structurel préexistant entre le montage des listeners/requêtes frontend et la matrice RBAC des `firestore.rules` Production** :
- Les règles Firestore Production font correctement leur travail de barrière serveur et rejettent les requêtes tenant-wide illégitimes (`salary_advances`, `payroll_bonuses`, `payroll_deductions`, `invitations`, `employees`), ce qui génère les notifications `FirestoreSubscriptionRegistry`, `useRealtimeSubscription` et `[EmployeeRepository.listAll] Error fetching employees:`.
- Sur le Grand Livre, c'est au contraire `SubscriptionAccessControl.ts:17` qui rejette côté frontend les rôles caissiers (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`) alors que `BusinessContext.tsx:273` monte pourtant `useLedgerTransactionsState` pour ces rôles.

---

## 3. État Git et version Production (Phase 0)

| Contrôle | Valeur vérifiée | Statut |
|---|---|---|
| Branche active | `main` | PASS |
| `HEAD` local | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | PASS |
| `origin/main` | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | PASS |
| Working tree (suivis) / Index staged | Propre / Vide | PASS |
| Déploiement Vercel Production | `dpl_GktekEBufLJP7UfptP4hFs1tRneX` (`Ready`, commit cloné `450a7ee`, vérifié au Gate 17D.2E) | PASS |
| `firestore.rules` en Production | Version antérieure à Gate 17D.2E (`93807a4:firestore.rules`, `SHA256_16=910cf7ed92d1e5a5`, vérifiée en direct au Gate 17D.2C ; aucun déploiement Firebase depuis). *(Note : l'appel MCP `firebase_get_security_rules` a rencontré un `ConnectTimeoutError` réseau ponctuel sur `firebasedataconnect.googleapis.com` lors de cette session ; `git diff 51ea3fe HEAD -- firestore.rules` est vide.)* | PASS |

---

## 4. Analyse individuelle des six groupes d'anomalies (Phase 1)

### 4.1 `salary_advances`, `payroll_bonuses`, `payroll_deductions`
- **Hooks / composants :** `BusinessContext.tsx:295–297` → `useSalaryAdvances`, `usePayrollBonuses`, `usePayrollDeductions` (`src/hooks/useRepositories.ts:516–541`) → `useRealtimeSubscription`.
- **Requête exacte :** `where("business_id", "==", adminBusinessId)` + `limit(300)` (aucun filtre `employeeId`).
- **Rôles déclenchant la requête :** tous les rôles sauf `roleUpper === "EMPLOYEE"` (`BusinessContext.tsx:260, 272`), donc **y compris tous les caissiers (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `TELLER`), `DIRECTOR`, `HR_MANAGER`, `SUPERVISOR`, `GUEST` et rôle vide `""`**.
- **`SubscriptionAccessControl.ts` :** aucune entrée dans `COLLECTION_PERMISSIONS` → laisse passer vers Firestore.
- **Règle Firestore Production (`firestore.rules:2229–2287`) :** `allow list` exige `isSuperAdmin() || (isTenantScoped(bizId) && (isTenantPayrollOrHrReader(bizId) || isSelfEmployeeRecord(resource.data)))`.
  - `isTenantPayrollOrHrReader` (`L289–306`) n'autorise que `['owner', 'admin', 'manager', 'owner_admin', 'accountant', 'hr_payroll', 'auditor']` (+ `isDocBusinessOwner`).
- **Incompatibilité démontrée :** tous les caissiers, `DIRECTOR`, `HR_MANAGER`, `SUPERVISOR` et rôles vides montent une requête tenant-wide sans `employeeId` → **rejet Firestore `permission-denied`** → logs `FirestoreSubscriptionRegistry` + `useRealtimeSubscription`.

### 4.2 `invitations`
- **Hooks / composants :** `BusinessContext.tsx:299` → `useInvitations(adminBusinessId)` (`src/hooks/useRepositories.ts:333–340`) → `useRealtimeSubscription` ; également `useInvitationsManager` (`src/hooks/useInvitationsManager.ts:9`).
- **Requête exacte :** `where("business_id", "==", adminBusinessId)` + `limit(300)`.
- **`SubscriptionAccessControl.ts` :** aucune entrée dans `COLLECTION_PERMISSIONS` → laisse passer vers Firestore.
- **Règle Firestore Production (`firestore.rules:1330–1343`) :** `allow list` exige `isSuperAdmin() || (email == getAuthEmail()) || isTenantAdminOrManager(bizId)`.
  - `isTenantAdminOrManager` (`L190–207`) n'autorise que `['owner', 'admin', 'manager', 'owner_admin']` (+ `isDocBusinessOwner`).
- **Incompatibilité démontrée :** non seulement les caissiers, `DIRECTOR`, `HR_MANAGER` et rôles vides, **mais aussi `ACCOUNTANT`, `AUDITOR` et `HR_PAYROLL`** reçoivent `adminBusinessId !== undefined` dans `BusinessContext.tsx:272, 299` → **rejet Firestore `permission-denied` systématique** sur `invitations`.

### 4.3 `employees` (`EmployeeRepository.listAll`)
- **Appelants :**
  - `src/components/cash/CashConsole.tsx:826` (`useEffect` au montage de la console de caisse).
  - `src/repositories/CashManagementRepository.ts:351` (résolution des employés éligibles aux caisses).
  - `src/components/ledger/BulkTransactionImportDialog.tsx:289, 373, 513`.
  - `src/components/org/components/OrganizationBulkImportModal.tsx:361`.
- **Requête exacte (`src/repositories/EmployeeRepository.ts:601–611`) :** `getDocs(query(collection(db, "employees"), where("business_id", "==", businessId)))` — appel SDK direct contournant `realtimeManager` et `SubscriptionAccessControl`.
- **Règle Firestore Production (`firestore.rules:1216–1231`) :** `allow list` exige `isSuperAdmin() || isTenantPayrollOrHrReader(bizId) || isAttendanceSupervisor(bizId) || isSelfEmployeeDoc(empId, resource.data)`.
- **Incompatibilité démontrée :** tout caissier (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`) ouvrant `CashConsole`, ainsi que `DIRECTOR` ou `HR_MANAGER`, déclenche un `list` global sur `employees` → **rejet Firestore `permission-denied`** → `console.error("[EmployeeRepository.listAll] Error fetching employees:", err)` (`L608`) et retour silencieux de `[]`.

### 4.4 `ledger_transactions` (Grand Livre) — Phase 2
- **Parcours complet :**
  `ConnectedFinanceLedger.tsx:42–45, 74–98` ← `BusinessContext.tsx:273–281` (`ledgerBusinessId = canMountGlobalLedgerListener(roleUpper) ? activeBusinessId : undefined`) ← `useLedgerTransactionsState` (`src/hooks/useLedgerTransactions.ts:30–85`) ← `useRealtimeSubscription('ledger_transactions', [{ field: 'business_id', operator: '==', value: business_id }], { orderByField: 'date', orderDirection: 'desc', limitCount: 500 })` ← `realtimeManager.ts:71` ← `SubscriptionAccessControl.ts:17` ← `firestore.rules:1556–1586`.
- **Index composite :** `(business_id ASC, date DESC)` est bien déclaré dans `firestore.indexes.json:12–18` (64/64 `READY` en Production depuis Gate 14A).
- **Pagination / double comptage :** requête bornée `limit(500)` triée `date desc`, filtrage période/branche/département dans `LedgerFilterEngine` (`useLedgerTransactions.ts:70`) ; pas de double comptabilisation dans ce hook.
- **Cause démontrée (Type B — Contradiction RBAC frontend + classification d'erreur) :**
  1. `canMountGlobalLedgerListener()` (`useRealtimeEnterpriseSync.ts:8–33`) inclut `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `SENIOR_TELLER`, `JUNIOR_TELLER`, `TELLER`, `HR_PAYROLL`, `OWNER_ADMIN`, `AUDITOR`.
  2. `firestore.rules:1556–1578` (`canReadLedgerTransaction`) autorise également tous ces rôles côté serveur.
  3. **MAIS `SubscriptionAccessControl.ts:17`** définit :
     `ledger_transactions: { capability: "accounting.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"] }`
     — **excluant tous les caissiers** (qui ont `accounting.view` explicitement refusé dans `TELLER_DENIED_CAPABILITIES` de `PermissionService.ts:765` et `modules.accounting = false`).
  4. `realtimeManager.ts:75` renvoie `new Error('Access denied to collection "ledger_transactions" for role "...". Missing capability "accounting.view".')` **sans `.code = "permission-denied"`**.
  5. `classifyLedgerReadError()` (`LedgerRepository.ts:205–216`) ne reconnaît pas le texte `"Access denied ..."` comme `PERMISSION_DENIED` → classe l'erreur en **`UNKNOWN`** → `ConnectedFinanceLedger.tsx:86` affiche **`"Erreur de chargement du Grand Livre"`**.

---

## 5. Tableau de classification des anomalies (Phase 4)

| Collection | Fichier & lignes | Requête | Rôles concernés | Permission frontend | Règle Firestore | Type & Cause | Sévérité | Correction proposée (sans modification) |
|---|---|---|---|---|---|---|---|---|
| `ledger_transactions` | `BusinessContext.tsx:273`, `SubscriptionAccessControl.ts:17`, `LedgerRepository.ts:205–216`, `ConnectedFinanceLedger.tsx:86` | `where(business_id==b), orderBy(date, desc), limit(500)` | Caissiers (`JUNIOR/SENIOR/HEAD/MASTER_HEAD_TELLER`) | `accounting.view` exigée par `SubscriptionAccessControl`, absente pour caissiers | `canReadLedgerTransaction` autorise caissiers | **Blocage RBAC frontend** (`Missing capability "accounting.view"`) reclassé en `UNKNOWN` *(hors erreur réseau/token si autre rôle)* | **P1** | Aligner `BusinessContext.tsx:273` (`canMountGlobalLedgerListener`) avec les rôles ayant réellement accès au Grand Livre (ne pas monter le listener global GL pour les caissiers si non autorisés à `accounting.view`), et reconnaître `"access denied"` dans `classifyLedgerReadError`. |
| `salary_advances` | `BusinessContext.tsx:272, 295`, `useRepositories.ts:516–523` | `where(business_id==b), limit(300)` | Tellers, `DIRECTOR`, `HR_MANAGER`, `SUPERVISOR`, rôle vide | Aucune règle dans `SubscriptionAccessControl` | `isTenantPayrollOrHrReader \|\| isSelfEmployeeRecord` | **`permission-denied` Firestore** — `adminBusinessId` fail-open (`L272`) | **P1** | Remplacer `adminBusinessId` par `canReadTenantWideHrPayroll ? activeBusinessId : undefined` (allowlist fail-closed). |
| `payroll_bonuses` | `BusinessContext.tsx:272, 296`, `useRepositories.ts:525–532` | `where(business_id==b), limit(300)` | Tellers, `DIRECTOR`, `HR_MANAGER`, `SUPERVISOR`, rôle vide | Aucune règle dans `SubscriptionAccessControl` | `isTenantPayrollOrHrReader \|\| isSelfEmployeeRecord` | **`permission-denied` Firestore** — `adminBusinessId` fail-open (`L272`) | **P1** | Utiliser `canReadTenantWideHrPayroll ? activeBusinessId : undefined`. |
| `payroll_deductions` | `BusinessContext.tsx:272, 297`, `useRepositories.ts:534–541` | `where(business_id==b), limit(300)` | Tellers, `DIRECTOR`, `HR_MANAGER`, `SUPERVISOR`, rôle vide | Aucune règle dans `SubscriptionAccessControl` | `isTenantPayrollOrHrReader \|\| isSelfEmployeeRecord` | **`permission-denied` Firestore** — `adminBusinessId` fail-open (`L272`) | **P1** | Utiliser `canReadTenantWideHrPayroll ? activeBusinessId : undefined`. |
| `invitations` | `BusinessContext.tsx:272, 299`, `useRepositories.ts:333–340` | `where(business_id==b), limit(300)` | Tellers, `ACCOUNTANT`, `AUDITOR`, `HR_PAYROLL`, `HR_MANAGER`, `DIRECTOR`, rôle vide | Aucune règle dans `SubscriptionAccessControl` | `isTenantAdminOrManager \|\| own email` | **`permission-denied` Firestore** — `adminBusinessId` trop large (`L272`) | **P1** | Créer un garde explicite `canManageTenantInvitations` (`SUPER_ADMIN`, `OWNER`, `OWNER_ADMIN`, `ADMIN`, `MANAGER`) et passer `undefined` aux autres rôles. |
| `employees` | `EmployeeRepository.ts:601–611`, `CashConsole.tsx:826`, `CashManagementRepository.ts:351` | `getDocs(where(business_id==b))` | Tellers (`JUNIOR/SENIOR/HEAD/MASTER_HEAD_TELLER`), `DIRECTOR`, `HR_MANAGER` | Appel direct SDK (hors `realtimeManager`) | `isTenantPayrollOrHrReader \|\| isAttendanceSupervisor \|\| isSelfEmployeeDoc` | **`permission-denied` Firestore** — appel non gardé par rôle | **P1** | Garder l'appel `EmployeeRepository.listAll` dans `CashConsole.tsx:826` et `CashManagementRepository.ts:351` derrière `canReadAllEmployeesInTenant` (ou réutiliser `employees` déjà résolus dans `BusinessContext` / endpoint backend dédié pour l'assignation de caisse). |

---

## 6. Matrice RBAC (Phase 3 — Code vs Firestore Rules Production)

Légende : **R-All** = lecture tenant-wide · **R-Own** = lecture propre uniquement · **W** = écriture · **∅** = aucun accès.

| Rôle | `salary_advances` / `payroll_bonuses` / `payroll_deductions` (Rules) | `invitations` (Rules) | `employees` (Rules) | `ledger_transactions` (Rules) | `ledger_transactions` (`SubscriptionAccessControl`) |
|---|---|---|---|---|---|
| `SUPER_ADMIN` | R-All / W | R-All / W | R-All / W | R-All (W serveur) | Autorisé |
| `OWNER` | R-All / W | R-All / W | R-All / W | R-All (W serveur) | Autorisé |
| `OWNER_ADMIN` | R-All / W | R-All / W | R-All / W | R-All (W serveur) | Autorisé (via `can`) |
| `ADMIN` | R-All / W | R-All / W | R-All / W | R-All (W serveur) | Autorisé |
| `MANAGER` | R-All / W | R-All / W | R-All / W | R-All (W serveur) | Autorisé |
| `ACCOUNTANT` | R-All (∅ W) | **R-Own (email) uniquement** | R-All (∅ W) | R-All (W serveur) | Autorisé |
| `AUDITOR` | R-All (∅ W) | **R-Own (email) uniquement** | R-All (∅ W) | R-All (∅ W) | Autorisé (via `can`) |
| `HR_PAYROLL` | R-All (∅ W) | **R-Own (email) uniquement** | R-All (∅ W) | R-All (∅ W) | Dépend de `can("accounting.view")` |
| `DIRECTOR` | **R-Own uniquement** *(hors `isTenantPayrollOrHrReader`)* | **R-Own uniquement** | **R-Own uniquement** | **R-Own uniquement** | Autorisé (dans `allowedRoles`) |
| `HR_MANAGER` | **R-Own uniquement** *(hors `isTenantPayrollOrHrReader`)* | **R-Own uniquement** | **R-Own uniquement** | **R-Own uniquement** | Refusé |
| `EMPLOYEE` | R-Own (∅ W) | R-Own (email) | R-Own (∅ W) | R-Own (∅ W) | Refusé |
| `JUNIOR_TELLER` | R-Own (∅ W) | R-Own (email) | R-Own (∅ W) | R-All (Rules) | **BLOQUÉ (`accounting.view` refusé)** |
| `SENIOR_TELLER` | R-Own (∅ W) | R-Own (email) | R-Own (∅ W) | R-All (Rules) | **BLOQUÉ (`accounting.view` refusé)** |
| `HEAD_TELLER` | R-Own (∅ W) | R-Own (email) | R-Own (∅ W) | R-All (Rules) | **BLOQUÉ (`accounting.view` refusé)** |
| `MASTER_HEAD_TELLER` | R-Own (∅ W) | R-Own (email) | R-Own (∅ W) | R-All (Rules) | **BLOQUÉ (`accounting.view` refusé)** |

---

## 7. Analyse des règles Firestore Production

- Les règles Firestore Production (`93807a4`, identiques sur ces 6 collections à `450a7ee`) sont **cohérentes et restrictives** : elles empêchent toute fuite inter-tenants et toute lecture RH/invitations par les caissiers ou employés.
- **Aucune modification de `firestore.rules` n'est recommandée pour corriger ces erreurs** : le défaut réside dans le frontend qui monte des requêtes globales pour des rôles qui n'y ont pas droit.

---

## 8. Analyse spécifique du Grand Livre (Phase 2)

- **Classification de l'erreur :** **B (Problème RBAC frontend indépendant)** + **D (Reclassification d'erreur en `UNKNOWN` dans `LedgerRepository.ts:205–216`)**.
- L'erreur n'est pas due à un index manquant (`(business_id ASC, date DESC)` est présent et `READY`), ni à une conséquence des erreurs `salary_advances`/`invitations`.
- `ConnectedFinanceLedger.tsx:74–98` affiche correctement un bandeau d'erreur sans simuler un tableau vide, mais le libellé `"Erreur de chargement du Grand Livre"` masque qu'il s'agit d'un refus `SubscriptionAccessControl` (pour les caissiers) faute de correspondance `"access denied"` dans `classifyLedgerReadError`.

---

## 9. Risques de sécurité

- **Aucun élargissement de `firestore.rules` ne doit être effectué.**
- Conserver `ACCOUNTANT` et `AUDITOR` hors de `isTenantAdminOrManager` (`invitations` reste réservé à `OWNER`/`ADMIN`/`MANAGER`/`OWNER_ADMIN`/`SUPER_ADMIN`).
- Conserver les caissiers hors de `salary_advances`, `payroll_bonuses`, `payroll_deductions`, `invitations`, `employees` (liste globale) et `accounting.view`.
- Conserver `MASTER_HEAD_TELLER` sans droit d'approbation des transferts internes.

---

## 10. Corrections minimales proposées (par priorité, sans modification)

1. **P1-A (`src/contexts/BusinessContext.tsx:260–308`) :** supprimer la denylist fail-open `adminBusinessId = isEmployeeOnlyRole ? undefined : activeBusinessId` et la remplacer par des **allowlists fail-closed explicites** alignées 1:1 avec `firestore.rules` :
   - `hrPayrollBusinessId` (`canReadTenantWideHrPayroll`) → `salary_advances`, `payroll_bonuses`, `payroll_deductions`, `payroll_cycles`, `salary_structures`, `payroll_profiles`, `payroll_inputs_snapshots`, `overtime_requests`, `absence_events`, `compensation_models`, `payroll_policies`.
   - `adminManagerBusinessId` (`SUPER_ADMIN`, `OWNER`, `OWNER_ADMIN`, `ADMIN`, `MANAGER`) → `invitations`, `forensic_logs`, `role_profiles`, `branch_department_links`, `events`.
   - `analyticsReaderBusinessId` (`isTenantAnalyticsReaderRole(roleUpper)`) → `invoices`.
2. **P1-B (`src/hooks/useRealtimeEnterpriseSync.ts:8–33` + `src/repositories/LedgerRepository.ts:205–216`) :**
   - Retirer les rôles caissiers (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `TELLER`) de `GLOBAL_LEDGER_LISTENER_ROLES` s'ils n'ont pas la capacité `accounting.view` (ou vérifier explicitement `PermissionService.can("accounting.view")`), afin que `BusinessContext` ne monte plus de listener global `ledger_transactions` condamné à être bloqué par `SubscriptionAccessControl`.
   - Dans `classifyLedgerReadError()`, reconnaître `"access denied"` comme `PERMISSION_DENIED` afin d'éviter un libellé générique trompeur.
3. **P1-C (`src/components/cash/CashConsole.tsx:826` + `src/repositories/CashManagementRepository.ts:351`) :**
   - Conditionner l'appel `EmployeeRepository.listAll(businessId)` aux seuls rôles autorisés à lister tous les employés (`canReadAllEmployeesInTenant`), et réutiliser la liste déjà présente en contexte (ou un endpoint backend dédié pour l'assignation de caisse) sans émettre de `getDocs` interdit depuis le client.

---

## 11. Tests nécessaires (Phase 5)

- **Couverture existante :** `Gate15AFinancialDataReliability.test.ts` (couvre `canMountGlobalLedgerListener` et `useLedgerTransactionsState`), `Gate17D2CR2EmployeeOwnPayroll.test.ts` (`11/11`), `Gate17D2CR2EmployeeOwnPayrollEmulator.test.ts` (`7/7`), `Gate17BFirestoreRulesEmulator.test.ts` (`3/3`).
- **Tests manquants à ajouter lors d'une future gate de remédiation :**
  1. Matrice `BusinessContext` : vérifier que `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `DIRECTOR`, `HR_MANAGER` et `""` ne montent **aucun** listener global sur `salary_advances`, `payroll_bonuses`, `payroll_deductions`, `invitations` ni `ledger_transactions`.
  2. Matrice `BusinessContext` : vérifier que `ACCOUNTANT`, `AUDITOR` et `HR_PAYROLL` ne montent **pas** `useInvitations`, tout en conservant `salary_advances`/`payroll_bonuses`/`payroll_deductions` et `ledger_transactions`.
  3. Test unitaire `CashConsole` / `CashManagementRepository` : vérifier qu'aucun appel `EmployeeRepository.listAll` n'est émis pour un rôle caissier.
  4. Test unitaire `classifyLedgerReadError` : vérifier que `"Access denied to collection ..."` est classé `PERMISSION_DENIED`.
  5. Tests Firestore Emulator multi-rôles & multi-tenants sur `salary_advances`, `payroll_bonuses`, `payroll_deductions`, `invitations` et `employees` (non-régression Gates 17A–17D).

---

## 12. Plan de validation après correction future

1. Suites unitaires RBAC + `BusinessContext` + `LedgerRepository` + `CashConsole`.
2. Suites Firestore Emulator (règles intactes, OpenJDK 21).
3. `npx tsc --noEmit`, `npm run build`, `git diff --check`.
4. Revue indépendante, commit/push contrôlé Vercel, puis validation authentifiée supervisée Production par rôle (`OWNER`, `MANAGER`, `ACCOUNTANT`, `AUDITOR`, `EMPLOYEE`, `JUNIOR_TELLER`, `HEAD_TELLER`, `SUPER_ADMIN`).

---

## 13. Informations impossibles à confirmer sans observation authentifiée supervisée

1. **Rôle exact connecté lors de l'incident Production** (les traces fournies ne précisent pas quel compte/rôle était connecté ; le tableau de la Section 4 couvre tous les rôles susceptibles de produire exactement cette combinaison).
2. **Code d'erreur Firestore exact** (`permission-denied` vs `failed-precondition` vs `unavailable`) de chaque trace réseau Production (les payloads réseau/console complets n'étaient pas joints).
3. **Vérification live de la règle Firestore active via MCP** lors de cette session (`ConnectTimeoutError` ponctuel sur `firebasedataconnect.googleapis.com` ; la preuve cryptographique `910cf7ed92d1e5a5` provient de Gate 17D.2C, sans aucun déploiement Firebase depuis).

---

`AUDIT COMPLETED — STRICT READ-ONLY`

- **Aucun code modifié.**
- **Aucune règle Firestore modifiée.**
- **Aucune donnée Production modifiée.**
- **Aucun commit.**
- **Aucun push.**
- **Aucun déploiement.**
