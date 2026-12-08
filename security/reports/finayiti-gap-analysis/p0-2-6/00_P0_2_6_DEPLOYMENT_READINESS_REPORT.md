# P0-2.6 — Validation Fonctionnelle Finale et Préparation du Déploiement Firestore

**Date :** 2026-12-08  
**Branche :** `main`  
**HEAD de référence :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict :** `READY_FOR_PRODUCTION_REVIEW`  
**Exécution en production :** **NON EXÉCUTÉE** (Stop Gate respecté — dossier prêt pour revue et approbation humaine).

---

## 1. Empreinte & Configuration Firestore

| Élément | Valeur observée |
|---|---|
| Fichier de règles | `firestore.rules` |
| SHA-256 (`firestore.rules`) | `6C2EF9D9825F8D8005D72E8B2FDF3A24F0A9D1C10AC63586C118391316E7A5AB` |
| `.firebaserc` | Absent du dépôt (`--project <projectId>` requis explicitement au déploiement) |
| `firebase.json` → `firestore[0].database` | `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` |
| `firebase.json` → `firestore[0].rules` | `firestore.rules` |
| Émulateurs (`firebase.json`) | `auth` (`127.0.0.1:9099`), `firestore` (`127.0.0.1:8088`) |

---

## 2. Phase A — Mise à jour des 2 assertions obsolètes (`PhaseD4B24RulesHardening.test.ts`)

Aucune règle de `firestore.rules` n'a été assouplie. Les deux assertions obsolètes de `src/tests/unit/security/PhaseD4B24RulesHardening.test.ts` reflétaient l'état pré-P0-2.5 et ont été alignées sur le verrouillage strict P0-2.5 :

1. **`3.1 /idempotency_keys/{id}`** (`L83-90`) :
   - **Avant :** attendait `allow create, update, delete: if false;` + `allow read: if isAuthenticated() && ...`.
   - **Après :** vérifie `allow read, write: if false;` et l'absence de toute directive `allow read :` (zéro lecture et zéro écriture client).
   - **Preuve comportementale émulateur :** `PASS [2]` dans `e2e-p026-emulator.ts` (`getDoc`, `setDoc`, `updateDoc`, `deleteDoc` refusés même pour `OWNER`).

2. **`6.1 /branch_safes/{id}`** (`L131-139`) :
   - **Avant :** attendait `isTenantAdminOrManager(getBusinessId(resource.data))` sur écriture.
   - **Après :** vérifie `allow create, update, delete: if false;` et l'absence de `isTenantCashOperator` (verrouillage backend Admin SDK complet, plus strict que D4-B-2.4).
   - **Preuve comportementale émulateur :** `PASS [3]` dans `e2e-p026-emulator.ts` (lecture autorisée au tenant, `create`/`update`/`delete` refusés aux caissiers ET à `OWNER`).

---

## 3. Phase B — Audit des 6 collections connexes

| Collection | Règle effective (`firestore.rules`) | Producteurs / Consommateurs (`src/` & `server.ts`) | Isolation & Contrôle | Statut |
|---|---|---|---|---|
| `cash_registers` | `L1265-1274` : `get`/`list` `isTenantScoped`, `create`/`delete` `isTenantAdminOrManager`, `update` `isBranchScopedCashAuthorizedUpdate` | Aucun producteur/consommateur non-test dans `src/` ni `server.ts` (référencée uniquement dans `P0SecurityRemediation.test.ts`). Alias legacy de `cash_tills`. | Isolation tenant + scoping succursale | `EXISTING_POLICY_SAFE` |
| `cash_settlements` | `L1325-1334` : `get`/`list` `isTenantScoped`, `create`/`update`/`delete` `isTenantAdminOrManager` avec `business_id` immuable | `src/repositories/CashSettlementRepository.ts` (`getByBusiness`, `save` via `setDoc`). | Isolation tenant + restreint Admin/Manager | `EXISTING_POLICY_SAFE` |
| `financial_snapshots` | `L1446-1452` : `get`/`list` `isTenantScoped`, `create`/`update` `isTenantFinanceOrManager`, `delete` `isSuperAdmin()` | `src/repositories/accounting/FinancialSnapshotRepository.ts` (`save`, `listByBusiness`, `getLatest`). | Isolation tenant + Finance/Manager uniquement, suppression bloquée | `EXISTING_POLICY_SAFE` |
| `bank_reconciliations` | `L1454-1460` : `get`/`list` `isTenantScoped`, `create`/`update` `isTenantFinanceOrManager`, `delete` `isSuperAdmin()` | `src/repositories/accounting/BankReconciliationRepository.ts` (`save`, `listByBusiness`). | Isolation tenant + Finance/Manager uniquement, suppression bloquée | `EXISTING_POLICY_SAFE` |
| `audit_logs` | `L636-641` : `get`/`list` `isTenantScoped`, `create` `canCreateAuditLog(request.resource.data)`, `update, delete: if false;` | Admin : `ServerAttendanceService.ts`. Fallback client : `ForensicLogRepository.ts`, `PayrollTaxConfigurationSection.tsx`. Lecteurs : `AuditConsole.tsx`, `IdentityConsistencyChecker.tsx`, `EmployeeDirectory.tsx`, `SaaSLicensingConsole.tsx`, `useRealtimeEnterpriseSync.ts`, `SynchronizationEngine.ts`. | Append-only immuable (aucune modification/suppression client possible) | `EXISTING_POLICY_SAFE` |
| `enterprise_audit_logs` | `L650-658` : `get`/`list` `isTenantScoped`, `create` `canCreateAuditLog` + blocage `global`/`GLOBAL`/`none`/`''`, `update, delete: if false;` | Client : `src/modules/workflow/AuditEngine.ts` (`addDoc`). Lecteur : `AuditConsole.tsx`. | Append-only immuable + blocage spoofing `GLOBAL` | `EXISTING_POLICY_SAFE` |

---

## 4. Phase C & D — Dépendances de lecture par rôle & Règles effectives

- **Lectures fonctionnelles validées sur émulateur (`127.0.0.1:8088`) pour les 8 rôles :**
  - `OWNER`, `MASTER_HEAD_TELLER`, `HEAD_TELLER`, `MANAGER`, `ACCOUNTANT`, `SENIOR_TELLER`, `JUNIOR_TELLER`, `AUDITOR` (`PASS [4]` à `PASS [11]`) peuvent lire `ledger_transactions`, `cash_tills`, `branch_safes`, `till_sessions`, `internal_transfers`, `cash_settlements`, `financial_snapshots`, `bank_reconciliations` dans leur propre tenant.
- **Contrôles négatifs validés sur émulateur :**
  - Isolation cross-tenant : propriétaire Tenant B refusé sur tous les documents Tenant A (`PASS [12]`).
  - `AUDITOR` refusé en écriture sur toutes les collections financières et de reporting (`PASS [13]`).
  - Utilisateur non authentifié refusé en lecture et écriture (`PASS [14]`).
  - `ACCOUNTANT` autorisé en création/mise à jour sur `financial_snapshots` et `bank_reconciliations`, refusé en `delete` ; `JUNIOR_TELLER` refusé en écriture (`PASS [15]`).
  - `enterprise_audit_logs` : append-only vérifié + blocage `GLOBAL` (`PASS [16]`).
  - Rôle inconnu (`UNKNOWN_GUEST_ROLE`) refusé en écriture (`PASS [17]`).
  - Écritures Admin SDK (`ledger_transactions`, `idempotency_keys`) lisibles côté client uniquement pour `ledger_transactions` ; `idempotency_keys` reste illisible côté client (`PASS [18]`).
- **Règles effectives & Wildcards :**
  - `match /{document=**} { allow read, write: if false; }` (`L2418-2420` / fin de fichier) verrouille tout chemin non explicitement autorisé.
  - `match /businesses/{businessId}/{subcollection}/{document=**}` (`L942-951`) ne couvre que les sous-collections de `/businesses/{businessId}` (en excluant `settings`, `features`, `subscriptions`, `entitlements`, `employees`, `payroll_cycles`) et n'interfère avec aucune collection racine verrouillée en P0-2.5.

---

## 5. Phase E & F — Résultats de validation

| Vérification | Commande / Cible | Résultat |
|---|---|---|
| Émulateur Firestore live (`e2e-p026-emulator.ts`) | `127.0.0.1:8088` (`demo-finopsht-emulator`) | **PASS — 18/18 checks** |
| Suites Vitest sécurité (`--maxWorkers=1`) | 10 fichiers (`P026`, `PhaseD4B24`, `P025`, `P024`, `P023`, `P022`, `P021`, `P01`, `RbacStep1`, `RbacStep3`) | **PASS — 10/10 fichiers, 110/110 tests** |
| Vérification TypeScript | `npm run lint` (`tsc --noEmit`) | **PASS — Exit code 0** |
| Build de production | `npm run build` (`vite build` + `esbuild server.ts`) | **PASS — `dist/`, `dist/server.cjs`, `api/_server.cjs`** |
| Hygiène Git | `git diff --check` | **PASS — Aucun conflit ni erreur d'espacement** |

---

## 6. Phase G — Plan de déploiement sécurisé et de rollback (NON EXÉCUTÉ)

> [!CAUTION]
> **Ne pas déployer `firestore.rules` avant que le backend P0-2.1..P0-2.4 soit déployé et actif en production.**  
> Si les nouvelles règles sont activées alors qu'un ancien client ou serveur n'utilise pas encore les routes `/api/ledger/*`, `/api/cash/*` et `/api/transfers/*`, les écritures directes Client SDK seront légitimement rejetées (`PERMISSION_DENIED`).

### 6.1 Préconditions obligatoires
1. **Revue humaine & commit/tag :** valider et committer l'ensemble P0-2.1 → P0-2.6 sur `main` (actuellement modifications locales non commitées sur `HEAD` `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`).
2. **Déploiement Backend d'abord :** déployer l'API Express (`server.ts` / `api/_server.cjs` sur Vercel / Node) et le frontend compilé (`dist/`), et vérifier que `FIREBASE_SERVICE_ACCOUNT` / Admin SDK est opérationnel.
3. **Vérification projet & base nommée :** `.firebaserc` étant absent du dépôt, passer explicitement `--project <PRODUCTION_PROJECT_ID>` et vérifier que `firebase.json` cible bien la base `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`.
4. **Vérification empreinte `firestore.rules` avant déploiement :**
   - SHA-256 attendu : `6C2EF9D9825F8D8005D72E8B2FDF3A24F0A9D1C10AC63586C118391316E7A5AB`.

### 6.2 Ordre de déploiement recommandé (lors de la fenêtre approuvée)
1. Sauvegarder les règles actuellement actives en production depuis la console Firebase ou via export CLI avant toute poussée.
2. Déployer le backend + frontend (P0-2.1 à P0-2.4) et vérifier `/api/health` (ou endpoint de santé serveur).
3. Déployer uniquement les règles Firestore :
   ```bash
   firebase deploy --project <PRODUCTION_PROJECT_ID> --only firestore:rules
   ```
4. Smoke tests immédiats post-déploiement (sur un compte test / tenant de validation) :
   - Lecture `ledger_transactions`, `cash_tills`, `branch_safes`, `till_sessions`, `internal_transfers` par un utilisateur autorisé.
   - Création d'une écriture comptable via l'UI (routée par `/api/ledger/...`) et vérification de la persistance.
   - Vérification dans les logs serveur qu'aucune erreur `PERMISSION_DENIED` inattendue n'apparaît sur les flux migrés.

### 6.3 Plan de Rollback (en cas d'incident critique post-déploiement)
1. **Rollback règles Firestore immédiat (prioritaire, < 1 min) :**
   - Depuis la Console Firebase → Firestore → Rules → Historique des versions : restaurer la révision précédente publiée avant P0-2.5/P0-2.6.
   - Ou en CLI depuis un checkout de référence pré-P0-2.5 (`git show 31c91b8eafcb8fe206f9503f72eb64f5d651b5f4:firestore.rules > /tmp/firestore.rules.rollback`) puis déployer cette version restaurée.
2. **Rollback applicatif si nécessaire :** redéployer le déploiement Vercel / Node précédent.
3. **Audit post-incident :** analyser les requêtes ayant reçu `PERMISSION_DENIED` dans Cloud Logging / Audit Logs avant toute nouvelle tentative.

---

## 7. Gate de fin P0-2.6

- **Statut final :** `READY_FOR_PRODUCTION_REVIEW`
- **Aucune commande de déploiement (`firebase deploy`, `vercel --prod`) et aucun `git commit`/`git push` n'ont été exécutés.**
