# FINOPS — RAPPORT DE SÉCURITÉ FINAL DES EXPORTS DE GOUVERNANCE

**Périmètre :** `POST /api/governance/export`, `src/services/governance/GovernanceExportService.ts`, `src/components/admin/settings/sections/DataManagementSection.tsx`, `node dist/server.cjs`  
**Verdict sécurité global :** **`PARTIAL`** (architecture, contrôles RBAC, isolation tenant, masquage des salaires, neutralisation CSV, garantie d'audit bloquant et fail-closed HTTP `401`/`503` vérifiés **`PASS`** ; exécution HTTP authentifiée contre Firestore Emulator **`NOT_VERIFIED`** faute de Java sur l'hôte).

---

## 1. Synthèse des garanties de sécurité vérifiées

| Contrôle de sécurité | Mécanisme vérifié | Preuve | Statut |
|---|---|---|---|
| Authentification obligatoire | Middleware `authenticateToken` sur `POST /api/governance/export` | HTTP `401` sans token et `503` *fail-closed* avec jeton invalide sur `node dist/server.cjs` | `PASS` |
| Autorisation stricte (`OWNER` & `SUPER_ADMIN` uniquement) | `validateGovernanceExportAccess` (`server.ts:3098`, `GovernanceExportService.ts:13-22`) | `GovernanceExportServer.test.ts` (`MANAGER`, `ACCOUNTANT`, `AUDITOR`, Tellers, rôle inconnu -> `403 FORBIDDEN_EXPORT_ROLE`) | `PASS` |
| Isolation multi-tenant | `resolveServerRouteTenant` (`server.ts:464-530`) + filtre `.where("business_id", "==", cleanBizId)` + `belongsToTenant` | `GovernanceExportServer.test.ts` (aucun document `biz-B` exporté) | `PASS` |
| Exclusion des salaires bruts dans `employees` | Projection explicite `{ id, name, role, branchId, departmentId, status }` (`GovernanceExportService.ts:154-166`) | `GovernanceExportServer.test.ts` (`baseSalary`, `grossSalary`, `netPaid` absents) | `PASS` |
| Prévention injection de formules CSV | `escapeCsvCellSafe` (`=`, `+`, `-`, `@` préfixés par `'`) | `GovernanceExportServer.test.ts` (`'=cmd`, `'+Jean Dupont`) | `PASS` |
| Audit atomique bloquant avant transmission | `adminDb.collection("forensic_logs").add(...)` exécuté avant `return` ; lève `500 AUDIT_LOG_FAILED` en cas d'échec | `GovernanceExportServer.test.ts` (`failAudit: true` -> aucun fichier renvoyé) | `PASS` |
| Suppression des contournements client-side | `DataManagementSection.tsx` appelle uniquement `POST /api/governance/export` et exige `auditLogId` avant téléchargement | Inspection directe `DataManagementSection.tsx` | `PASS` |
| Preuve HTTP authentifiée sur Firestore Emulator | `firebase emulators:exec --only auth,firestore` | Bloqué par absence de Java sur l'hôte (`Could not spawn java -version`) | `NOT_VERIFIED` |
| Vérification navigateur UI `DATA` | `/dashboard?tab=settings` | Aucun navigateur automatisable sur l'hôte | `NOT_VERIFIED` |
