# FINOPS — RAPPORT SÉCURITÉ DES EXPORTS DE GOUVERNANCE SERVEUR (`POST /api/governance/export`)

**Objectif :** Supprimer la dépendance au `BusinessContext` client et garantir l'autorisation RBAC, l'isolation tenant, le masquage des salaires bruts et la journalisation `GOVERNANCE_DATA_EXPORT` via Firebase Admin SDK **avant** toute transmission de fichier.  
**Verdict :** **`PASS`** (logique serveur, RBAC, isolation tenant, garantie d'audit Admin SDK, neutralisation CSV, non-régression `71/71`, `tsc --noEmit`, `npm run build` et contrôle HTTP sur `dist/server.cjs`).

---

## 1. Architecture et fichiers créés / modifiés

| Fichier | Rôle |
|---|---|
| `src/services/governance/GovernanceExportService.ts` *(nouveau)* | Service serveur pur (`validateGovernanceExportAccess`, `validateGovernanceExportParams`, `executeGovernanceExport`, `escapeCsvCellSafe`). Lit les données tenant via `adminDb`, exclut les salaires bruts de l'export employés, neutralise l'injection CSV (`=`, `+`, `-`, `@`), écrit l'événement `GOVERNANCE_DATA_EXPORT` dans `forensic_logs` via Admin SDK et interrompt l'export (`500 AUDIT_LOG_FAILED`) si l'écriture d'audit échoue. |
| `server.ts` (`L16`, `L3089-3121`) | Endpoint `POST /api/governance/export` protégé par `authenticateToken` et `resolveServerRouteTenant`. |
| `src/components/admin/settings/sections/DataManagementSection.tsx` | Appelle exclusivement `POST /api/governance/export` via `safeFetchJson` ; ne lit plus les données exportées depuis `BusinessContext` et ne déclenche le téléchargement qu'après confirmation `auditLogId` retournée par le serveur. |
| `src/tests/unit/security/GovernanceExportServer.test.ts` *(nouveau)* | 6 tests unitaires couvrant RBAC, isolation tenant, exclusion salaires, injection CSV, paramètres invalides et échec bloquant de journalisation. |

---

## 2. Contrôles de sécurité et résultats des tests

| Scénario testé | Résultat | Statut |
|---|---|---|
| `OWNER` dans son tenant / `SUPER_ADMIN` | Autorisé ; export `ledger` (CSV/JSON), `employees` (CSV/JSON), `audit_logs` (JSON) | `PASS` |
| `MANAGER`, `ACCOUNTANT`, `AUDITOR`, `MASTER_HEAD_TELLER`, `HEAD_TELLER`, `SENIOR_TELLER`, `JUNIOR_TELLER`, rôle inconnu | Refusé (`403 FORBIDDEN_EXPORT_ROLE`) avant lecture des données | `PASS` |
| Token absent / invalide sur `POST /api/governance/export` (`dist/server.cjs`) | `401` (sans token) / `503` (Admin SDK sans clé privée locale) | `PASS` |
| Catégorie inconnue / format invalide / `audit_logs` en CSV | Refusé (`400 INVALID_EXPORT_PARAMS`) | `PASS` |
| Exclusion des salaires bruts (`baseSalary`, `grossSalary`, `netPaid`) dans `employees` | Aucune donnée salariale présente dans le fichier exporté | `PASS` |
| Injection de formules CSV (`=cmd`, `+Jean Dupont`) | Préfixée (`'=cmd`, `'+Jean Dupont`) | `PASS` |
| Échec d'écriture `forensic_logs` côté serveur | Export annulé (`500 AUDIT_LOG_FAILED`), aucun fichier renvoyé | `PASS` |
| Isolation multi-tenant | Les documents d'un autre `business_id` (`biz-B`) ne sont jamais exportés | `PASS` |

---

## 3. Suite de non-régression exécutée

| Contrôle | Résultat exact |
|---|---|
| `npx vitest run` (6 fichiers : `GovernanceExportServer`, `SettingsP2Sections`, `SettingsRbacAndGovernance`, `DashboardSixTabsAudit`, `PermissionService`, `FinancialRatioEngineCanonical`) | **71/71 PASS** (6 + 8 + 17 + 18 + 12 + 10) |
| `npm run lint` (`tsc --noEmit`) | **PASS** (code 0) |
| `npm run build` | **PASS** (code 0) |
| Validation visuelle navigateur | **`NOT_VERIFIED`** (aucun navigateur automatisable disponible sur l'hôte) |
