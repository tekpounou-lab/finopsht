# FINOPS — AUDIT TECHNIQUE, FONCTIONNEL ET RBAC DES SETTINGS

**Route auditée :** `/dashboard?tab=settings` (`BusinessAdministrationCenter.tsx`)  
**Périmètre :** 6 onglets (`Général`, `Organisation`, `Paie & RH`, `Finance & Opérations`, `Administration`, `Intelligence`), 20 sous-sections, gouvernance `OWNER` / `SUPER_ADMIN`, rôles & `operational_profile`, API backend (`server.ts`) et règles Firestore (`firestore.rules`).  
**Statut :** Audit technique complet (pré-correctifs).

---

## 1. Cartographie complète des 6 onglets et 20 sous-sections

| Onglet | Sous-section (`id`) | Composant | Source de données / Persistance | État réel |
|---|---|---|---|---|
| 1. Général | `OVERVIEW` | `SettingsHomeDashboard` | `BusinessContext` | Opérationnel (lecture) |
| 1. Général | `USER_PROFILE` | `UserProfileSection` | `UserProfileRepository` / `users/{uid}` | Opérationnel |
| 1. Général | `PROFILE` | `BusinessProfileSection` | `BusinessAdministrationRepository.updateBusinessProfile` -> `businesses/{id}` | Opérationnel |
| 1. Général | `BRANDING` | `BrandingSection` | `BusinessAdministrationRepository.updateSettings` -> `business_settings/{id}` | Opérationnel |
| 2. Organisation | `VISUALIZER` | `OrganizationStructureSection` | `BusinessContext` (`branches`, `departments`, `employees`) | Opérationnel (lecture) |
| 2. Organisation | `ORGANIZATION` | `BranchDepartmentSection` | `BranchRepository`, `DepartmentRepository`, `OrganizationIntegrityService` | Opérationnel |
| 2. Organisation | `ROLES` | `RolesPermissionsSection` | `business_settings/{id}` (`roleModuleMatrix`, `permissionMatrix`, `customRoles`) | **PARTIAL** (rôles caissiers/audit manquants dans `DEFAULT_CORE_ROLES`, pas de garde création/suppression de rôles réservés) |
| 2. Organisation | `APPROVAL_POLICIES` | `ApprovalPoliciesSection` | `BusinessAdministrationRepository.updateSettings` | Opérationnel |
| 3. Paie & RH | `PAYROLL_POLICIES` | `PayrollPoliciesSection` | `BusinessAdministrationRepository.updateSettings` | Opérationnel |
| 3. Paie & RH | `PAYROLL_TAXES` | `PayrollTaxConfigurationSection` | `TaxPolicyEngine` + `updateSettings` | Opérationnel |
| 3. Paie & RH | `ATTENDANCE_POLICIES` | `AttendancePoliciesSection` | `BusinessAdministrationRepository.updateSettings` | Opérationnel |
| 4. Finance & Ops | `FEATURES` | `ModulesAndFeaturesSection` | `features/{id}` (SUPER_ADMIN) + `business_settings/{id}` | **PARTIAL** (`canManageRoles` inclut `MANAGER` en divergence avec `SECTION_ALLOWED_ROLES.FEATURES`) |
| 4. Finance & Ops | `DATA` | `DataManagementSection` | Aucun appel repository/API | **NON FONCTIONNEL** (boutons statiques sans `onClick`) |
| 4. Finance & Ops | `AUDIT` | `SecurityAuditSection` | `ForensicLogRepository.listByBusiness` | Opérationnel (onglet Journal) |
| 4. Finance & Ops | `HEALTH` | `BusinessHealthSection` | `BusinessContext` / Snapshot | Opérationnel (lecture) |
| 5. Administration | `SUBSCRIPTION` | `FeatureSubscriptionSection` | `SubscriptionService.upgradePlan` / `updateFeatures` (SUPER_ADMIN) | Opérationnel |
| 5. Administration | `INTEGRATIONS` | `IntegrationSection` | Tableau `INTEGRATIONS` codé en dur | **SIMULÉ / STATIQUE** (boutons sans `onClick`) |
| 5. Administration | `NOTIFICATIONS` | `NotificationSection` | `UserProfileRepository.setEmailNotificationsEnabled` | Opérationnel (email) |
| 5. Administration | `SECURITY` | `SecurityAuditSection` | Onglet `POLICIES` sans état/persistance ; `AUDIT` réel | **PARTIAL** (toggles MFA/IP statiques) |
| 6. Intelligence | `AI` | `AiAssistantSection` | `INSIGHTS` codés en dur + `setTimeout` simulé | **SIMULÉ** (aucun appel `/api/cfo/analyze`) |

---

## 2. Audit prioritaire : Gouvernance OWNER vs SUPER_ADMIN

- **Règles Firestore (`firestore.rules:14-27, 756-766, 895-965`) :**
  - `isSuperAdmin()` vérifie les claims JWT (`is_super_admin`, `super_admin`, `role == 'SUPER_ADMIN'`) ou emails vérifiés autorisés.
  - `users/{userId}` interdit à tout non-`SUPER_ADMIN` (y compris `OWNER`) de modifier `is_super_admin`, `isSuperAdmin`, `super_admin` ou de promouvoir `role` à `SUPER_ADMIN` (`L759-760`).
  - `businesses/{businessId}/settings/features` et `business_settings/{businessId}` interdisent à `OWNER` / `MANAGER` d'écrire `features`, `subscription`, `plan`, `tier`, `entitlements` (`L895-963`).
- **Visibilité OWNER dans Settings (`RolesPermissionsSection.tsx`, `ModulesAndFeaturesSection.tsx`) :**
  - `OWNER` peut consulter la ligne `SUPER_ADMIN` dans la matrice des modules (`RolesPermissionsSection.tsx:26`, `RoleModuleMatrixGrid.tsx:69`) et consulter les modules activés pour son organisation (`ModulesAndFeaturesSection.tsx`).
  - **Défauts identifiés (P0/P1) :**
    1. **P0 — `RolesPermissionsSection.tsx:228-324` & `BusinessAdministrationRepository.ts:109` :** `handleCreateCustomRole`, `handleDeleteRole`, `handleSaveAll` et `updateSettings` ne bloquent pas côté code la création/duplication/suppression d'un rôle réservé (`SUPER_ADMIN`, `SYSTEM`, `OWNER`) ni l'injection d'une clé `SUPER_ADMIN` / `SYSTEM` dans `roleModuleMatrix` ou `permissionMatrix` lors de `updateSettings`.
    2. **P1 — `ModulesAndFeaturesSection.tsx:198` :** `canManageRoles` autorise `MANAGER` alors que `SECTION_ALLOWED_ROLES.FEATURES` restreint la section à `["SUPER_ADMIN", "OWNER"]`.
    3. **P1 — `RolesPermissionsSection.tsx:26` :** `DEFAULT_CORE_ROLES` ne liste que 6 rôles (`SUPER_ADMIN`, `OWNER`, `ADMIN`, `MANAGER`, `SUPERVISOR`, `EMPLOYEE`) et omet `MASTER_HEAD_TELLER`, `HEAD_TELLER`, `ACCOUNTANT`, `SENIOR_TELLER`, `JUNIOR_TELLER`, `AUDITOR`.

---

## 3. Audit exhaustif des rôles et `operational_profile`

### 3.1 Rôles identifiés dans le code
- **Rôles principaux :** `SUPER_ADMIN`, `OWNER` (100), `MASTER_HEAD_TELLER` (85), `HEAD_TELLER` (80), `MANAGER` (70), `ACCOUNTANT` (65), `SENIOR_TELLER` (50), `JUNIOR_TELLER` (30), `AUDITOR` (20).
- **Rôles additionnels / legacy présents dans `PermissionService.ts` et `role.permissions.ts` :** `SYSTEM`, `ADMIN`, `OWNER_ADMIN`, `DIRECTOR`, `HR_MANAGER`, `PAYROLL_MANAGER`, `CFO`, `CONTROLLER`, `SUPERVISOR`, `TEAM_LEADER`, `TELLER` (legacy), `EMPLOYEE`, `GUEST`, `UNASSIGNED`.
- **Invariants vérifiés dans `PermissionService.ts:715-880` & `operationalProfilePolicy.ts` :**
  - `MASTER_HEAD_TELLER` & `HEAD_TELLER` : `transfer.approve = DENY`, `transfer.reject = DENY` ; `cash.supervise = ALLOW`.
  - `AUDITOR` : strictement lecture seule (`AUDITOR_MUTATION_CAPS` bloquées).
  - `operational_profile` canoniques : `"vendeur" | "polyvalent" | "teller"` uniquement ; profils retirés (`"head_teller"`, `"manager"`, `"owner"`) et valeurs inconnues refusés par défaut (*fail-closed*).
  - **Défaut P1 (`BusinessAdministrationCenter.tsx:167, 192`) :** `SECTION_ALLOWED_ROLES.USER_PROFILE` omet `MASTER_HEAD_TELLER`, `HEAD_TELLER`, `ACCOUNTANT`, `SENIOR_TELLER`, `JUNIOR_TELLER`, `AUDITOR`, et `activeSection` s'initialise toujours à `"OVERVIEW"` même pour un rôle n'ayant accès qu'à `"USER_PROFILE"`.

---

## 4. Liste des défauts classés (P0 / P1 / P2)

| Priorité | Localisation | Défaut observé |
|---|---|---|
| **P0** | `RolesPermissionsSection.tsx:228-324`, `BusinessAdministrationRepository.ts:109` | Absence de garde bloquant la création/suppression de rôles réservés (`SUPER_ADMIN`, `SYSTEM`, `OWNER`) et la mutation des clés `SUPER_ADMIN` / `SYSTEM` dans `updateSettings`. |
| **P1** | `ModulesAndFeaturesSection.tsx:198` | Divergence RBAC : `canManageRoles` inclut `MANAGER` contrairement à `SECTION_ALLOWED_ROLES.FEATURES` (`["SUPER_ADMIN", "OWNER"]`). |
| **P1** | `RolesPermissionsSection.tsx:26` | `DEFAULT_CORE_ROLES` omet `MASTER_HEAD_TELLER`, `HEAD_TELLER`, `ACCOUNTANT`, `SENIOR_TELLER`, `JUNIOR_TELLER`, `AUDITOR`. |
| **P1** | `BusinessAdministrationCenter.tsx:167, 192` | `USER_PROFILE` omet les rôles caissiers/comptable/auditeur ; initialisation forcée sur `OVERVIEW` sans bascule vers la première section autorisée. |
| **P2** | `DataManagementSection.tsx`, `IntegrationSection.tsx`, `AiAssistantSection.tsx`, `SecurityAuditSection.tsx` (tab `POLICIES`) | Sections/boutons statiques ou simulés documentés explicitement (aucune fausse persistance silencieuse). |
