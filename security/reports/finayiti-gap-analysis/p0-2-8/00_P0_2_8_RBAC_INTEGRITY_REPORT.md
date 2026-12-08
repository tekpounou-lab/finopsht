# P0-2.8 — Revue Finale RBAC et Intégrité des Nouveaux Flux P0-2.7

**Date :** 2026-12-08  
**Branche :** `main`  
**HEAD de référence :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict :** **PASS**  
**Recommandation :** **Prêt pour revue de release** (aucune action Production, aucun commit ni push exécuté).

---

## 1. Revue de l'autorisation `CashContainerAdminService.saveSettlement`

### 1.1 Anomalies détectées et corrigées lors de la revue P0-2.8
1. **Délégation sur `operation: "LEDGER_WRITE"` + `targetBranchId` :**
   - En P0-2.7, `saveSettlement` appelait `BackendAuthorizationService.authorize` avec `operation: "LEDGER_READ"` et un `Set` local (`ALLOWED_SETTLEMENT_ROLES`), ce qui contournait `assertBranchScope` pour `MANAGER`.
   - **Correction P0-2.8 :** `saveSettlement` délègue désormais directement sur `operation: "LEDGER_WRITE"` avec `targetBranchId` dans `src/domains/cash/services/CashContainerAdminService.ts`.
2. **Suppression de l'alias non canonique `OWNER_ADMIN` :**
   - Dans `src/domains/rbac/operationalProfilePolicy.ts`, `isKnownSystemRole` n'inclut pas `OWNER_ADMIN` (`EXECUTIVE_RBAC_ROLES = ["OWNER", "MANAGER", "ADMIN", "SUPER_ADMIN"]`), donc `BackendAuthorizationService` le rejetait déjà (`FORBIDDEN_ROLE`) sauf si `isSuperAdmin === true`. La liste locale redondante contenant `OWNER_ADMIN` a été supprimée.

### 1.2 Rôles réellement acceptés et correspondance matrice FINOPS

| Rôle | Statut sur `saveSettlement` (`LEDGER_WRITE`) | Correspondance matrice FINOPS | Contrôle de périmètre |
|---|---|---|---|
| `OWNER` | **AUTORISÉ** | Rôle exécutif canonique | Tenant (`business_id == actor.business_id`) |
| `ADMIN` | **AUTORISÉ** | Rôle exécutif canonique | Tenant (`business_id == actor.business_id`) |
| `MANAGER` | **AUTORISÉ (branch-scoped)** | Rôle exécutif canonique | Tenant + succursale (`targetBranchId == actor.branch_id`) |
| `ACCOUNTANT` | **AUTORISÉ** | Rôle comptable canonique | Tenant (`business_id == actor.business_id`) |
| `SUPER_ADMIN` | **AUTORISÉ** | Administrateur plateforme | Multi-tenant contrôlé (`isSuperAdmin === true`) |
| `OWNER_ADMIN` | **REFUSÉ** (`FORBIDDEN_ROLE`) | Alias non canonique absent de `isKnownSystemRole` | Rejeté par `BackendAuthorizationService` |
| `AUDITOR` | **REFUSÉ** (`FORBIDDEN_ROLE`) | Lecture seule stricte | Bloqué par `BackendAuthorizationService` |
| `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `TELLER` | **REFUSÉ** (`FORBIDDEN_ROLE`) | Caissiers non autorisés sur écritures comptables/règlements | Bloqué par `LEDGER_WRITE_ROLES` |
| `EMPLOYEE`, `SUPERVISOR`, rôles inconnus | **REFUSÉ** (`FORBIDDEN_ROLE`) | Non autorisés | Fail-closed |

### 1.3 Validation, idempotence et atomicité
- **Validation stricte :** `id` obligatoire, `type` (`CASH_IN` | `CASH_OUT`), `amount_cents` entier `> 0`, `currency` (`HTG` | `USD`), `method` (`BANK_TRANSFER` | `CASH` | `CHECK` | `MOBILE_MONEY`), `category`, `date` (`YYYY-MM-DD`), `reference` non vide.
- **Anti-usurpation / Anti-élévation :** `claimedRole !== role` déclenche `PRIVILEGE_ESCALATION_DETECTED` ; `claimedBusinessId !== targetBusinessId` déclenche `TENANT_ISOLATION_VIOLATION` ; `created_by` et `updated_by` sont forcés côté serveur depuis `auth.uid`.
- **Idempotence :** `FinancialTransactionContext.execute` verrouille `idempotency_keys/CASH_SETTLEMENT_UPSERT__<key>` dans la même transaction ; un replay avec payload identique retourne `replayed: true`, un payload différent lève une erreur de conflit.
- **Atomicité :** l'écriture `cash_settlements/{id}`, le verrou `idempotency_keys` et le journal forensique HMAC V2 `forensic_logs` s'exécutent dans la même transaction Firestore. Un échec de l'écriture `forensic_logs` annule le règlement (`0` document persisté).

---

## 2. Intégrité des journaux d'audit

- **`forensic_logs` (`firestore.rules:643-648`) :** `allow create, update, delete: if false;`. Aucun Client SDK ne peut créer, modifier ou supprimer un document `forensic_logs`. `ForensicLogRepository.writeForensicLog` délègue exclusivement à `POST /api/audit/forensic-logs` sans fallback Client SDK (fail-closed).
- **`audit_logs` (`firestore.rules:636-641`) & `enterprise_audit_logs` (`firestore.rules:650-658`) :**
  - `hasValidAuditActorAttribution(data)` empêche le Client SDK de falsifier `actorId`, `actor_id`, `userId`, `user_id`, `actor_uid` ou `recordedBy` (doit correspondre strictement à `request.auth.uid`).
  - `hasConsistentTenantFields(data)` + `canCreateAuditLogForBiz` empêchent le Client SDK de falsifier `business_id` / `tenant_id` vers un autre tenant.
  - Les écritures `global` sur `audit_logs` sont restreintes aux événements d'authentification légitimes (`audit_type == 'AUTH_AUDIT_LOGS'` ou `eventType` d'authentification/sécurité listés explicitement) ; `enterprise_audit_logs` interdit totalement `global`/`GLOBAL`/`none`/`''`.
  - `allow update, delete: if false;` garantit l'immutabilité append-only sur les deux collections.
- **Distinction pré-session / financier :**
  - Les flux pré-session / onboarding légitimes (`EnterpriseAuditService`, `BusinessSetupService`, `AuditService`) restent fonctionnels en append-only sur `audit_logs`.
  - Tous les événements financiers officiels (`ledger_transactions`, `cash_tills`, `branch_safes`, `till_sessions`, `internal_transfers`, `cash_settlements`) passent exclusivement par le backend et produisent des journaux `forensic_logs` scellés par `FORENSIC_HMAC_SECRET_V2`.

---

## 3. Tests, fichiers modifiés et résultats exacts

### 3.1 Fichiers modifiés / créés en P0-2.8
- Modifié : `src/domains/cash/services/CashContainerAdminService.ts` (`saveSettlement` passé sur `operation: "LEDGER_WRITE"` + `targetBranchId`).
- Créé : `src/tests/unit/security/P028FinalRBACIntegrity.test.ts` (5 tests).
- Créé : `src/tests/e2e-p028-emulator.ts` (4 checks émulateur live avec inspection des documents persistés).
- Modifié (déterminisme émulateur) : `src/tests/e2e-p027-emulator.ts` (`testEnv.clearFirestore()`).
- Créé : `security/reports/finayiti-gap-analysis/p0-2-8/00_P0_2_8_RBAC_INTEGRITY_REPORT.md`.

### 3.2 Résultats exacts des validations

| Vérification | Périmètre | Résultat |
|---|---|---|
| Émulateur live (`src/tests/e2e-p028-emulator.ts`) | `127.0.0.1:8088` (`demo-finopsht-emulator`) : anti-falsification `audit_logs`/`forensic_logs`, événements auth/onboarding append-only immutables, replay idempotent `saveSettlement` et inspection du document persisté | **PASS — 4/4 checks** |
| Émulateur live (`src/tests/e2e-p027-emulator.ts`) | `127.0.0.1:8088` (`demo-finopsht-emulator`) : 8 rôles, multi-succursale, cross-tenant, `AUDITOR`, immutabilité, persistance `saveSettlement` | **PASS — 8/8 checks** |
| 14 suites Vitest sécurité (`--maxWorkers=1`) | `P028`, `P027`, `ForensicLogWriteRouting`, `P0SecurityRemediation`, `P026`, `PhaseD4B24`, `P025`, `P024`, `P023`, `P022`, `P021`, `P01`, `RbacStep1`, `RbacStep3` | **PASS — 14/14 fichiers, 136/136 tests** |
| Vérification TypeScript | `npm run lint` (`tsc --noEmit`) | **PASS — Exit code 0** |
| Build de production | `npm run build` (`vite build` + `esbuild server.ts`) | **PASS — Exit code 0** |
| Hygiène Git | `git diff --check` | **PASS — Exit code 0** |

---

## 4. Risques résiduels

- Sur `audit_logs` (utilisée en append-only par les flux client auth/onboarding), `canCreateAuditLog` verrouille `actorId`/`business_id` et interdit `update`/`delete`, mais ne contraint pas côté Rules les champs libres (`timestamp` client ou `userRole` descriptif). Les journaux financiers et d'audit sensibles utilisent quant à eux exclusivement `forensic_logs` (Server Admin SDK uniquement, horodatage serveur et signature HMAC V2).
- `financial_snapshots` (projection) et `bank_reconciliations` restent accessibles en écriture Client SDK aux rôles `isTenantFinanceOrManager` (sans suppression possible hors `SUPER_ADMIN`).

---

## 5. État Git avant / après P0-2.8

- **Avant P0-2.8 :** 23 fichiers modifiés (`M`) + 11 entrées non suivies (`??`, dont `security/`, `src/domains/accounting/`, `CashContainerAdminService.ts`, `e2e-p027-emulator.ts`, `P01`..`P027` tests).
- **Après P0-2.8 :** mêmes 23 fichiers modifiés (`M`, incluant la mise à jour de `CashContainerAdminService.ts`) + ajout de `src/tests/unit/security/P028FinalRBACIntegrity.test.ts`, `src/tests/e2e-p028-emulator.ts` et `security/reports/finayiti-gap-analysis/p0-2-8/00_P0_2_8_RBAC_INTEGRITY_REPORT.md` dans `??`.

---

## 6. Verdict final

- **Verdict :** **PASS**
- **Recommandation :** **Prêt pour revue de release** (déploiement à effectuer uniquement après revue humaine et validation du dossier P0-2.6/P0-2.7/P0-2.8 ; aucune opération Production, aucun commit ni push exécuté).
