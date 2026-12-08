# P0-2.7 — Clôture des Risques Résiduels des Collections Financières et d'Audit

**Date :** 2026-12-08  
**Branche :** `main`  
**HEAD de référence :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Statut global :** **PASS**  
**SHA-256 (`firestore.rules`) :** `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A`  
**Exécution en production :** **NON EXÉCUTÉE** (aucun `firebase deploy`, `vercel`, `git commit` ou `git push`).

---

## 1. Synthèse par collection

### 1.1 `cash_registers`
- **Politique avant :** `get`/`list` `isTenantScoped`, `create`/`delete` `isTenantAdminOrManager`, `update` `isBranchScopedCashAuthorizedUpdate`.
- **Risque identifié :** Collection financière legacy (alias historique de `cash_tills`) sans aucun producteur ni consommateur applicatif hors tests (`P0SecurityRemediation.test.ts`), mais encore ouverte en écriture Client SDK (`create`/`update`/`delete`), constituant une surface d'écriture parallèle inutile.
- **Décision :** Verrouillage complet backend-owned / gel legacy côté Client SDK.
- **Fichiers modifiés :** `firestore.rules`, `src/tests/unit/security/P026FunctionalRulesReadiness.test.ts`, `src/tests/unit/security/P027ResidualCollectionsHardening.test.ts`, `src/tests/e2e-p027-emulator.ts`.
- **Endpoints créés ou réutilisés :** Aucun (aucun producteur actif ; `cash_tills` via `/api/cash/tills` est la source active).
- **Tests :** `P027ResidualCollectionsHardening.test.ts` (test 1), `P0SecurityRemediation.test.ts` (11/11), `e2e-p027-emulator.ts` (`PASS [2]`, `PASS [3]`, `PASS [5]`, `PASS [6]`).
- **Politique finale :** `allow get, list` `isTenantScoped`; `allow create, update, delete: if false;` (`BACKEND_WRITE_ONLY`).
- **Risque résiduel :** Nul (aucune écriture client possible).
- **Statut :** **PASS**

### 1.2 `cash_settlements`
- **Politique avant :** `get`/`list` `isTenantScoped`, `create`/`update`/`delete` `isTenantAdminOrManager`.
- **Risque identifié :** Enregistrement financier officiel (règlements de trésorerie `CASH_IN` / `CASH_OUT`). `CashSettlementRepository.save()` utilisait directement `setDoc(doc(db, "cash_settlements", ...), ..., { merge: true })` sans validation serveur, sans idempotence et sans audit HMAC V2 ; la règle autorisait également `delete` aux Admin/Manager.
- **Décision :** Migration complète vers le backend (`POST /api/cash/settlements` + `CashContainerAdminService.saveSettlement`) avec `BackendAuthorizationService`, transaction Firestore, idempotence (`idempotency_keys`) et journalisation forensique HMAC V2 (`forensic_logs`), puis verrouillage `firestore.rules`.
- **Fichiers modifiés :** `src/domains/cash/services/CashContainerAdminService.ts`, `server.ts`, `src/repositories/CashSettlementRepository.ts`, `firestore.rules`, `src/tests/unit/security/P026FunctionalRulesReadiness.test.ts`, `src/tests/unit/security/P027ResidualCollectionsHardening.test.ts`, `src/tests/e2e-p027-emulator.ts`.
- **Endpoints créés ou réutilisés :** `POST /api/cash/settlements` (créé dans `server.ts`, authentifié via `authenticateToken`, autorisé via `BackendAuthorizationService` pour `OWNER`, `ADMIN`, `OWNER_ADMIN`, `MANAGER`, `ACCOUNTANT`, `SUPER_ADMIN` ; refuse `AUDITOR`, caissiers et rôles inconnus).
- **Tests :** `P027ResidualCollectionsHardening.test.ts` (tests 1–5), `e2e-p027-emulator.ts` (`PASS [2]`, `PASS [3]`, `PASS [4]`, `PASS [5]`, `PASS [6]`, `PASS [8]`).
- **Politique finale :** `allow get, list` `isTenantScoped`; `allow create, update, delete: if false;` (`BACKEND_OWNED_WITH_SCOPED_READ`).
- **Risque résiduel :** Nul côté Firestore Client SDK ; l'intégrité des écritures passe exclusivement par le serveur.
- **Statut :** **PASS**

### 1.3 `financial_snapshots`
- **Politique avant :** `get`/`list` `isTenantScoped`, `create`/`update` `isTenantFinanceOrManager`, `delete` `isSuperAdmin()`.
- **Risque identifié :** Produite par `FinancialSnapshotRepository.save()` (`FinancialDashboard.tsx`, `FinancialSnapshotBuilder.ts`). Il s'agit d'une **projection analytique dérivée** (KPI/snapshots calculés pour affichage), et non d'une écriture comptable officielle. Déjà restreinte à `isTenantFinanceOrManager` avec `businessId` immuable et `delete` bloqué aux tenants.
- **Décision :** Conserver en tant que projection contrôlée (`EXISTING_POLICY_SAFE` — pas de migration artificielle). Vérifier explicitement l'isolation et le blocage de `AUDITOR`, des caissiers et des rôles inconnus.
- **Fichiers modifiés :** Tests uniquement (`src/tests/unit/security/P027ResidualCollectionsHardening.test.ts`, `src/tests/e2e-p027-emulator.ts`).
- **Endpoints créés ou réutilisés :** Aucun (lecture/projection client contrôlée).
- **Tests :** `e2e-p027-emulator.ts` (`PASS [3]`, `PASS [5]`, `PASS [6]`), `P026FunctionalRulesReadiness.test.ts` (test 3).
- **Politique finale :** Inchangée (`isTenantScoped` en lecture, `isTenantFinanceOrManager` en create/update, `isSuperAdmin()` en delete).
- **Risque résiduel :** Faible (projection non autoritaire ; ne modifie ni `ledger_transactions` ni `cash_tills`).
- **Statut :** **PASS**

### 1.4 `bank_reconciliations`
- **Politique avant :** `get`/`list` `isTenantScoped`, `create`/`update` `isTenantFinanceOrManager`, `delete` `isSuperAdmin()`.
- **Risque identifié :** Définie dans `BankReconciliationRepository.ts` (aucun appelant UI actif), restreinte à `isTenantFinanceOrManager` avec `businessId` immuable et `delete` réservé à `isSuperAdmin()`. Ne modifie pas le Grand Livre ni les soldes caisses/coffres.
- **Décision :** Conserver la politique existante (`EXISTING_POLICY_SAFE`) avec vérification explicite des lectures/refus sur émulateur.
- **Fichiers modifiés :** Tests uniquement (`src/tests/e2e-p027-emulator.ts`).
- **Endpoints créés ou réutilisés :** Aucun.
- **Tests :** `e2e-p027-emulator.ts` (`PASS [3]`, `PASS [5]`, `PASS [6]`), `P026FunctionalRulesReadiness.test.ts` (test 3).
- **Politique finale :** Inchangée (`isTenantScoped` en lecture, `isTenantFinanceOrManager` en create/update, `isSuperAdmin()` en delete).
- **Risque résiduel :** Faible (espace de travail rapprochement restreint aux profils Finance/Manager, non supprimable par les tenants).
- **Statut :** **PASS**

### 1.5 `audit_logs`
- **Politique avant :** `get`/`list` `isTenantScoped`, `create` `canCreateAuditLog(request.resource.data)`, `update, delete: if false;`.
- **Risque identifié :** `ForensicLogRepository.writeForensicLog()` conservait un **fallback Client SDK dangereux** écrivant dans `audit_logs` via `setDoc` lorsque `POST /api/audit/forensic-logs` échouait ou retournait `503` (contournant ainsi le scellement HMAC V2 serveur). Par ailleurs, `AuditService.ts`, `EnterpriseAuditService.ts` et `BusinessSetupService.ts` effectuent des écritures append-only d'événements d'authentification/onboarding (`update`/`delete` bloqués par `firestore.rules`).
- **Décision :** **Suppression du fallback Client SDK dangereux** dans `ForensicLogRepository.writeForensicLog()` (désormais fail-closed : aucune écriture `audit_logs` si `/api/audit/forensic-logs` échoue). Conservation de `audit_logs` append-only (`canCreateAuditLog` + `update, delete: if false;`) pour les événements d'authentification et d'onboarding pré-session.
- **Fichiers modifiés :** `src/repositories/ForensicLogRepository.ts`, `src/tests/unit/security/ForensicLogWriteRouting.test.ts`, `src/tests/unit/security/P027ResidualCollectionsHardening.test.ts`, `src/tests/e2e-p027-emulator.ts`.
- **Endpoints créés ou réutilisés :** `POST /api/audit/forensic-logs` (réutilisé exclusivement par `ForensicLogRepository.writeForensicLog`).
- **Tests :** `ForensicLogWriteRouting.test.ts` (4/4), `P027ResidualCollectionsHardening.test.ts` (test 6), `e2e-p027-emulator.ts` (`PASS [3]`, `PASS [5]`, `PASS [7]`).
- **Politique finale :** `get`/`list` `isTenantScoped`, `create` `canCreateAuditLog`, `update, delete: if false;` (immuable) ; zéro fallback forensique depuis `ForensicLogRepository`.
- **Risque résiduel :** Faible (seuls les événements auth/onboarding non financiers utilisent encore `canCreateAuditLog` en append-only, sans possibilité de modification ni suppression).
- **Statut :** **PASS**

### 1.6 `enterprise_audit_logs`
- **Politique avant :** `get`/`list` `isTenantScoped`, `create` `canCreateAuditLog` + blocage `global`/`GLOBAL`/`none`/`''`, `update, delete: if false;`.
- **Risque identifié :** Journal append-only des workflows/approbations (`AuditEngine.ts` appelé par `ApprovalEngine.ts` et `WorkflowEngine.ts`, lu par `AuditConsole.tsx`). Déjà protégé par `canCreateAuditLog`, anti-spoofing `GLOBAL`, et `update, delete: if false;`.
- **Décision :** Conserver en append-only immuable (`EXISTING_POLICY_SAFE`) avec validation émulateur multi-tenant et immutabilité.
- **Fichiers modifiés :** Tests uniquement (`src/tests/e2e-p027-emulator.ts`).
- **Endpoints créés ou réutilisés :** Aucun.
- **Tests :** `e2e-p027-emulator.ts` (`PASS [3]`, `PASS [5]`, `PASS [7]`), `P026FunctionalRulesReadiness.test.ts` (test 3).
- **Politique finale :** Inchangée (`isTenantScoped` en lecture, `canCreateAuditLog` non-global en création, `update, delete: if false;`).
- **Risque résiduel :** Faible (journalisation d'état workflow append-only immuable, isolée par tenant).
- **Statut :** **PASS**

---

## 2. Vérifications exécutées

| Vérification | Périmètre | Résultat |
|---|---|---|
| Émulateur Firestore live (`src/tests/e2e-p027-emulator.ts`) | `127.0.0.1:8088` (`demo-finopsht-emulator`) — 8 rôles, multi-succursale, cross-tenant, `AUDITOR`, immutabilité, persistance Admin `saveSettlement` | **PASS — 8/8 checks** |
| Suites Vitest sécurité (`--maxWorkers=1`) | 13 fichiers (`P027`, `ForensicLogWriteRouting`, `P0SecurityRemediation`, `P026`, `PhaseD4B24`, `P025`, `P024`, `P023`, `P022`, `P021`, `P01`, `RbacStep1`, `RbacStep3`) | **PASS — 13/13 fichiers, 131/131 tests** |
| Vérification TypeScript | `npm run lint` (`tsc --noEmit`) | **PASS — Exit code 0** |
| Build de production | `npm run build` (`vite build` + `esbuild server.ts`) | **PASS — Exit code 0** |
| Hygiène Git | `git diff --check` | **PASS — Exit code 0** |

---

## 3. Conclusion

Les six collections résiduelles respectent désormais l'architecture **backend-owned** partout où cela est requis :
- Les collections financières officielles (`cash_registers`, `cash_settlements`) sont strictement verrouillées côté Client SDK (`allow create, update, delete: if false;`), et `cash_settlements` passe exclusivement par `POST /api/cash/settlements` avec `BackendAuthorizationService`, transaction Firestore, idempotence et audit HMAC V2.
- Le fallback Client SDK dangereux de `ForensicLogRepository.writeForensicLog()` vers `audit_logs` a été supprimé (fail-closed).
- Les projections (`financial_snapshots`), rapprochements (`bank_reconciliations`) et journaux append-only immuables (`audit_logs`, `enterprise_audit_logs`) conservent des politiques strictement scopées et non destructibles.

**Note :** Aucun déploiement ni commit n'a été effectué ; les résultats ci-dessus portent exclusivement sur le dépôt local et les émulateurs Firebase (`demo-finopsht-emulator`).
