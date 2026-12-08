# Dossier de Décision Release — Revue Finale GO / NO-GO P0-2 (FINOPS ERP)

**Date :** 2026-12-08  
**Auditeur :** Release Manager / Application Security Engineer (Audit indépendant READ-ONLY)  
**Dépôt :** `tekpounou-lab/finopsht` | **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict final :** **`NO_GO`**  
**Blockers identifiés :** **2** (2 voies d'écriture Client SDK encore actives sur `ledger_transactions` + disponibilité `FORENSIC_HMAC_SECRET_V2` / WIF Production `NOT VERIFIED`)

---

## 1. Résumé exécutif

Les phases **P0-2.1 à P0-2.8** ont migré les principaux producteurs du Grand Livre, des caisses, des coffres, des sessions, des transferts internes et des règlements vers le backend Express + Firebase Admin SDK, avec verrouillage correspondant dans `firestore.rules` (SHA-256 : `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A`) et **136/136 tests Vitest** + **12/12 checks émulateur P0-2.7/P0-2.8** réussis.

Toutefois, cette revue indépendante READ-ONLY établit un verdict **`NO_GO`** pour un déploiement immédiat en Production en raison de **deux blockers objectifs** :
1. **Deux voies d'écriture Client SDK actives sur `ledger_transactions`** subsistent dans le code applicatif monté en UI (`DataIntegrityDialog.tsx:220` via `FinanceLedger.tsx:822`, et `DepartmentIntegrityService.ts:254,318` via `SystemHealthConsole.tsx:107`). Le déploiement des nouvelles `firestore.rules` provoquerait `PERMISSION_DENIED` sur ces écrans.
2. **Configuration runtime Production non vérifiée (`NOT VERIFIED`)** : `FORENSIC_HMAC_SECRET_V2` est `MISSING` dans `.env.local` et `.env.example`, et sa présence (ainsi que celle des variables WIF complètes) sur Vercel Production ne peut pas être confirmée localement. Or `FinancialAuditService` bloque toute transaction backend si `FORENSIC_HMAC_SECRET_V2` est absent.

Aucune modification de code, aucun commit, aucun push et aucun déploiement n'ont été effectués.

---

## 2. État Git exact

- **Branche :** `main`
- **HEAD de référence :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
- **Fichiers modifiés (`M` — 23 fichiers) :**
  - **Préexistantes / dépendances :** `package.json`, `package-lock.json` (signalées dès l'état initial P0-1.3 ; attribution exacte antérieure à P0-2.1 non reconstituable sans diff détaillé externe -> attribution partielle).
  - **P0-2.1 à P0-2.8 :** `firestore.rules`, `server.ts`, `src/components/DashboardShell.tsx`, `src/components/cash/TransferPayoutDialog.tsx`, `src/domains/cash/services/CashTransferEngine.ts`, `src/domains/cash/services/ServerInternalTransferEngine.ts`, `src/domains/cash/services/TellerTransactionEngine.ts`, `src/domains/cash/services/TillSessionEngine.ts`, `src/domains/cash/services/TransferIntakeEngine.ts`, `src/domains/cash/services/TransferPayoutEngine.ts`, `src/pages/FinanceLedger.tsx`, `src/repositories/CashManagementRepository.ts`, `src/repositories/CashSettlementRepository.ts`, `src/repositories/EmployeeReceivableRepository.ts`, `src/repositories/ForensicLogRepository.ts`, `src/repositories/LedgerRepository.ts`, `src/repositories/PayrollRepository.ts`, `src/routes/transferRoutes.ts`, `src/tests/unit/security/ForensicLogWriteRouting.test.ts`, `src/tests/unit/security/P0SecurityRemediation.test.ts`, `src/tests/unit/security/PhaseD4B24RulesHardening.test.ts`.
- **Fichiers ajoutés / non suivis (`??` — 14 entrées) :**
  - `security/` (rapports d'audit et de phases P0-1.2 → P0-2.8)
  - `src/domains/accounting/` (services de sécurité comptable P0-1 / P0-2)
  - `src/domains/cash/services/CashContainerAdminService.ts`
  - `src/tests/e2e-p027-emulator.ts`, `src/tests/e2e-p028-emulator.ts`
  - `src/tests/unit/security/P01AccountingSecurityFoundations.test.ts`, `P021BackendLedgerWrites.test.ts`, `P022RemainingLedgerProducers.test.ts`, `P023BackendCashAndSafeWrites.test.ts`, `P024InternalTransferSecurity.test.ts`, `P025FirestoreFinancialRules.test.ts`, `P026FunctionalRulesReadiness.test.ts`, `P027ResidualCollectionsHardening.test.ts`, `P028FinalRBACIntegrity.test.ts`.
- **Fichiers supprimés :** `0`.
- **Secrets dans le diff Git :** `0` secret ou clé privée détecté dans `git diff`.
- **Fichiers de config suivis :** `vercel.json`, `firebase-applet-config.json` (`.firebaserc` absent du dépôt).

---

## 3. Cohérence des phases P0-2.1 à P0-2.8

| Domaine / Contrôle | État observé | Preuve |
|---|---|---|
| Ledger backend-owned (`LedgerRepository`, routes `/api/ledger/*`) | **PARTIAL** | Flux principaux migrés, mais **2 producteurs Client SDK actifs subsistent** : `DataIntegrityDialog.tsx:220` (`setDoc` sur `ledger_transactions`, monté dans `FinanceLedger.tsx:822`) et `DepartmentIntegrityService.ts:254,318` (`updateDoc` sur `ledger_transactions`, appelé par `SystemHealthConsole.tsx:107`). |
| Idempotence & unicité références (`idempotency_keys`, `ledger_reference_locks`) | **PASS** | `FinancialTransactionContext` + `firestore.rules:1311-1317` (`allow read, write: if false;`). |
| Reversal atomique & suppression contrôlée non postée | **PASS** | Vérifié dans `P021`, `P022`, `LedgerRepository.ts`. |
| `cash_tills`, `branch_safes`, `till_sessions` backend-owned | **PASS** | `CashContainerAdminService` + `firestore.rules:1259-1286` (`allow create, update, delete: if false;`). |
| Transferts internes & externes backend-owned | **PASS** | `ServerInternalTransferEngine` + `transferRoutes.ts` + `firestore.rules:1288-1324`. |
| `cash_settlements` & `cash_registers` backend-owned | **PASS** | `POST /api/cash/settlements` + `CashSettlementRepository.save` + `firestore.rules:1265-1270, 1325-1329`. |
| `forensic_logs` backend-only & `audit_logs` append-only | **PASS** | `ForensicLogRepository.writeForensicLog` sans fallback Client SDK + `firestore.rules:636-658`. |

---

## 4. Résultats RBAC

- Cohérence vérifiée entre `BackendAuthorizationService.ts`, `operationalProfilePolicy.ts`, `src/services/PermissionService.ts`, `server.ts`, `firestore.rules` et les suites `RbacStep1` (18/18), `RbacStep3` (35/35), `P028` (5/5) :
  - `AUDITOR` strictement en lecture seule (`FORBIDDEN_ROLE` côté backend et refus d'écriture Firestore).
  - `MASTER_HEAD_TELLER` et `HEAD_TELLER` ne peuvent ni approuver ni rejeter les transferts internes (`canApproveInternalTransferRole`).
  - `MANAGER` contraint à sa succursale (`assertBranchScope` sur opérations financières, y compris `saveSettlement` via `LEDGER_WRITE`).
  - `ACCOUNTANT` limité aux écritures comptables/règlements/projections sans privilèges d'administration système.
  - Rôle inconnu et alias non canoniques (`OWNER_ADMIN`) refusés (`isKnownSystemRole`).
  - `SUPER_ADMIN` et `claimedRole` protégés contre l'élévation côté client (`PRIVILEGE_ESCALATION_DETECTED`).

---

## 5. Résultats configuration et secrets (noms / présence uniquement)

| Paramètre / Variable | `.env.local` | `.env.example` | Vercel Production | Remarque |
|---|---|---|---|---|
| `FORENSIC_HMAC_SECRET_V2` | `MISSING` | `MISSING` | `NOT VERIFIED` | **Bloquant** : requis au runtime serveur (`FinancialAuditService`) |
| `VERCEL_OIDC_TOKEN` | `CONFIGURED` (len=1298) | absent | `NOT VERIFIED` | Jeton OIDC local présent |
| `GCP_WORKLOAD_IDENTITY_POOL_ID` | `CONFIGURED` (len=13) | `MISSING` | `NOT VERIFIED` | — |
| `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` | `CONFIGURED` (len=13) | `MISSING` | `NOT VERIFIED` | — |
| `GCP_PROJECT_NUMBER` / `GCP_SERVICE_ACCOUNT_EMAIL` | `MISSING` (len=0) | `MISSING` | `NOT VERIFIED` | Requis si WIF actif en runtime |
| `FIREBASE_ADMIN_PROJECT_ID` / `FIREBASE_ADMIN_PRIVATE_KEY` | `CONFIGURED` (len=8 / len=1732) | `MISSING` | `NOT VERIFIED` | `FIREBASE_ADMIN_CLIENT_EMAIL` `MISSING` (len=0) en local |
| `FINOPS_EMULATOR_ONLY` | absent (séparé) | absent | `NOT VERIFIED` | Séparation émulateur (`127.0.0.1:8088`, `9099`, `demo-finopsht-emulator`) propre |
| Projet Firebase / Base Firestore (`firebase.json`) | `CONFIGURED` | N/A | `CONFIGURED` (repo) | Base nommée : `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` ; `.firebaserc` absent (`--project finopsht` requis) |

---

## 6. Risques résiduels

1. **`DataIntegrityDialog.tsx:220` & `DepartmentIntegrityService.ts:254,318` (BLOQUANT) :** écritures Client SDK actives sur `ledger_transactions` incompatibles avec le verrouillage Firestore.
2. **`FORENSIC_HMAC_SECRET_V2` & WIF Production (`NOT VERIFIED` — BLOQUANT) :** disponibilité en environnement Vercel Production non confirmée.
3. **Données historiques :** documents existants pouvant présenter des variantes de champs legacy (`businessId` vs `business_id`) lors des lectures/mises à jour Admin SDK ; compatibilité partiellement gérée par `hasConsistentTenantFields` mais non testée contre un jeu de données Production.
4. **`audit_logs` :** `timestamp` et `userRole` descriptifs fournis par le client restent possibles sur événements auth/onboarding (`canCreateAuditLog` verrouille `actorId`, `business_id` et l'immutabilité) ; les preuves forensiques officielles sont exclusivement dans `forensic_logs`.
5. **`financial_snapshots` :** simple projection analytique (non comptable), restreinte à `isTenantFinanceOrManager` — non bloquant.
6. **`bank_reconciliations` :** écritures Client SDK encore autorisées pour `isTenantFinanceOrManager` (`delete` bloqué hors `SUPER_ADMIN`) — risque faible, non bloquant pour cette release.
7. **`cash_tills.balance_cents` & `branch_safes.balance_cents` :** projections gérées uniquement côté serveur (`0` écriture Client SDK active détectée dans `src/`).

---

## 7. Matrice GO / NO-GO

| Contrôle | Statut | Preuve | Risque | Bloquant |
|---|---|---|---|---|
| Absence de voie d'écriture Client SDK active sur collections verrouillées | **FAIL** | `DataIntegrityDialog.tsx:220` (`FinanceLedger.tsx:822`) & `DepartmentIntegrityService.ts:254,318` (`SystemHealthConsole.tsx:107`) | Casse UI (`PERMISSION_DENIED`) après déploiement des Rules | **OUI** |
| Secret `FORENSIC_HMAC_SECRET_V2` Production vérifié | **NOT VERIFIED** | Absent de `.env.local`/`.env.example` ; runtime Vercel Production non vérifiable localement | Panne totale des écritures backend (`FORENSIC_SECRET_MISSING`) | **OUI** |
| WIF / Credentials Firebase Admin Production vérifiés | **NOT VERIFIED** | Variables `GCP_PROJECT_NUMBER` / `GCP_SERVICE_ACCOUNT_EMAIL` vides en local ; Vercel Production `NOT VERIFIED` | Erreur 500/503 Admin SDK sur routes `/api/*` | **OUI** (précondition runtime) |
| Cohérence RBAC & séparation tenant/succursale | **PASS** | `BackendAuthorizationService`, `operationalProfilePolicy`, `P028` (5/5), `RbacStep1` (18/18), `RbacStep3` (35/35) | Faible | NON |
| Règles Firestore ciblées & émulateur live | **PASS** | `firestore.rules` SHA-256 `13753E...`, `e2e-p027` (8/8), `e2e-p028` (4/4), 14 suites Vitest (136/136) | Faible | NON |
| Build & Typage (`tsc --noEmit`, `vite build`, `esbuild`) | **PASS** | `npm run lint` (0), `npm run build` (0), `git diff --check` (0) | Nul | NON |
| Audit trails (`forensic_logs` backend-only, `audit_logs` append-only) | **PASS** | `ForensicLogRepository.ts`, `ForensicLogWriteRouting.test.ts` (4/4), `e2e-p028` | Faible (`timestamp`/`userRole` descriptifs sur `audit_logs`) | NON |
| `financial_snapshots` & `bank_reconciliations` | **PASS** | Restreints `isTenantFinanceOrManager`, suppression bloquée hors `SUPER_ADMIN` | Faible | NON |
| Compatibilité données historiques Production | **NOT VERIFIED** | Aucune lecture/test sur données Production (interdit) | Moyen (champs legacy) | NON (recommandé en smoke test) |

**Comptage matrice :** `PASS: 5` | `PARTIAL: 0` | `FAIL: 1` | `NOT VERIFIED: 3` | `BLOCKED: 0`  
**Blockers critiques :** **2** (voies Client SDK restantes sur `ledger_transactions` + `FORENSIC_HMAC_SECRET_V2`/WIF Production non vérifiés).

---

## 8. Ordre de déploiement recommandé (NON EXÉCUTÉ — après levée des blockers)

1. **Prérequis & sauvegardes :**
   - Migrer `DataIntegrityDialog.tsx` et `DepartmentIntegrityService.ts` vers des endpoints backend (ou les désactiver) et revalider.
   - Configurer et vérifier `FORENSIC_HMAC_SECRET_V2` (>= 32 caractères) et WIF / Admin SDK dans Vercel Production.
   - Sauvegarder les règles Firestore actuellement actives en Production (Console Firebase) et créer un commit/tag propre sur `main`.
2. **Backend & Frontend Vercel (`https://finopsht.vercel.app`) :**
   - Commande ultérieure possible : `vercel --prod` (après `git commit` + `git push origin main` ou CI GitHub).
   - Validation attendue : endpoint de santé `/api/health` OK et routes `/api/ledger/*`, `/api/cash/*`, `/api/transfers/*` actives avant le verrouillage Firestore.
   - Risque : si un ancien bundle frontend reste servi en cache pendant que les règles sont verrouillées, les anciennes écritures Client SDK échoueront.
3. **Firestore Security Rules sur la base nommée exacte :**
   - Commande ultérieure possible :
     ```bash
     firebase deploy --project finopsht --only firestore:rules
     ```
     *(cible `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` via `firebase.json` ; vérifier SHA-256 `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A`).*
4. **Vérifications post-déploiement en lecture seule :**
   - Contrôler les logs serveur Vercel (absence de `FORENSIC_SECRET_MISSING`, `500`, `PERMISSION_DENIED`) et vérifier l'affichage en lecture seule des tableaux de bord.

---

## 9. Plan de rollback (NON EXÉCUTÉ)

1. **Rollback Firestore Rules (< 1 min, prioritaire) :**
   - Console Firebase → Firestore → Rules → Historique des versions → restaurer la révision antérieure à P0-2.5/P0-2.7, ou depuis un checkout `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4` redéployer `firebase deploy --project finopsht --only firestore:rules`.
2. **Rollback Vercel :**
   - Promouvoir le déploiement Vercel précédent (`vercel rollback` ou via Dashboard Vercel).

---

## 10. Liste précise des conditions à satisfaire avant release

1. **Migrer ou neutraliser** `DataIntegrityDialog.tsx:220` et `DepartmentIntegrityService.ts:254,318` pour éliminer toute écriture Client SDK active sur `ledger_transactions`.
2. **Configurer et vérifier** `FORENSIC_HMAC_SECRET_V2` (secret dédié >= 32 caractères) et la configuration WIF / Firebase Admin dans **Vercel Production**.
3. **Commiter et taguer** l'ensemble des modifications P0-2 sur `main` (préservation des modifications `package.json`/`package-lock.json` vérifiée au préalable).
4. **Déployer Backend + Frontend Vercel avant** le déploiement des `firestore.rules`.

---

## 11. Conclusion

**Verdict final : `NO_GO`** — L'architecture backend-owned P0-2.1 à P0-2.8 et la matrice RBAC sont solides sur émulateurs, mais la présence de **2 voies d'écriture Client SDK encore actives sur `ledger_transactions`** et l'absence de vérification runtime de **`FORENSIC_HMAC_SECRET_V2` / WIF en Production** interdisent un passage immédiat en Production avant levée de ces conditions.
