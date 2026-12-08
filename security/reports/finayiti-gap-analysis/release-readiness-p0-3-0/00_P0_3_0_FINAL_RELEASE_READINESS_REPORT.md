# P0-3.0 — Release Readiness Gate Final — FINOPS ERP

**Date :** 2026-12-08  
**Mode :** Audit strictement READ-ONLY (aucun déploiement, aucune modification de code ou de règles, aucun commit/push)  
**Dépôt :** `tekpounou-lab/finopsht` | **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict final :** **`NO_GO`** *(Blocage critique : `FORENSIC_HMAC_SECRET_V2` absent de Vercel Production ; échanges OIDC/IAM WIF et runtime Production `NOT VERIFIED`)*.

---

## 1. Résumé exécutif

L'ensemble des développements **P0-1 à P0-2.11** est techniquement cohérent en local : `firestore.rules` possède l'empreinte SHA-256 attendue (`13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A`), aucune voie d'écriture Client SDK active vers `ledger_transactions` ne subsiste dans les parcours migrés (`DataIntegrityDialog`, `DepartmentIntegrityService`, `PayrollService`), et les derniers contrôles `npm run lint`, `npm run build` et émulateurs ont tous réussi.

Cependant, la décision de release est **`NO_GO`** car la vérification en lecture seule de Vercel Production (`vercel env ls production`) révèle que **`FORENSIC_HMAC_SECRET_V2` (et `FORENSIC_HMAC_SECRET`) est totalement absent de Vercel Production**. En raison du comportement fail-closed de `FinancialAuditService`, son absence bloquerait 100 % des écritures financières backend en Production (`FORENSIC_SECRET_MISSING`). De plus, l'échange OIDC/IAM réel vers Google Cloud WIF et l'état IAM du service account ne sont pas vérifiables en mode READ-ONLY local (`NOT VERIFIED`).

---

## 2. État Git avant / après

- **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
- **Avant / Après P0-3.0 (identique — audit READ-ONLY strict) :**
  - **26 fichiers modifiés (`M`) :** `firestore.rules`, `package.json`, `package-lock.json`, `server.ts`, `src/components/DashboardShell.tsx`, `src/components/cash/TransferPayoutDialog.tsx`, `src/components/ledger/DataIntegrityDialog.tsx`, `src/domains/cash/services/{CashTransferEngine,ServerInternalTransferEngine,TellerTransactionEngine,TillSessionEngine,TransferIntakeEngine,TransferPayoutEngine}.ts`, `src/domains/organization/services/DepartmentIntegrityService.ts`, `src/pages/FinanceLedger.tsx`, `src/repositories/{CashManagement,CashSettlement,EmployeeReceivable,ForensicLog,Ledger,Payroll}Repository.ts`, `src/routes/transferRoutes.ts`, `src/services/payroll/PayrollService.ts`, `src/tests/unit/security/{ForensicLogWriteRouting,P0SecurityRemediation,PhaseD4B24RulesHardening}.test.ts`.
  - **19 entrées non suivies (`??`) :** `security/`, `src/domains/accounting/`, `src/domains/cash/services/CashContainerAdminService.ts`, `src/domains/payroll/services/PayrollReversalAdminService.ts`, `src/tests/e2e-p02{7,8,9,11}-emulator.ts`, `src/tests/unit/security/P0{1,21..29,211}*.test.ts` (plus le présent rapport P0-3.0).

---

## 3. Résultat WIF

- **Variables présentes sur Vercel Production (`vercel env ls production` — lecture seule, valeurs masquées) :**
  - `GCP_PROJECT_NUMBER` : `CONFIGURED` (Secret Production, créé il y a 11j)
  - `GCP_WORKLOAD_IDENTITY_POOL_ID` : `CONFIGURED` (Secret Production, créé il y a 11j)
  - `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` : `CONFIGURED` (Secret Production, créé il y a 11j)
  - `GCP_SERVICE_ACCOUNT_EMAIL` : `CONFIGURED` (Secret Production, créé il y a 11j)
- **Code (`src/lib/firebaseAdmin.ts`) :** utilise `@vercel/oidc` (`getVercelOidcToken`) + `GrpcCompatibleWifAuthClient` (`IdentityPoolClient`) avec scopes `cloud-platform`, `datastore`, `identitytoolkit`, `userinfo.email`.
- **Limites de preuve :** l'audience exacte configurée dans le pool GCP, l'émetteur OIDC, les permissions IAM minimales du service account et le succès réel de l'échange de jeton en Production sont **`NOT VERIFIED`** sans accès console/API GCP ou exécution runtime Production.

---

## 4. Résultat Firebase Admin

- **Projet & Base Firestore (`firebase-applet-config.json` & `src/lib/firebaseAdmin.ts:85-87,366-367`) :**
  - `projectId` : `finopsht`
  - `firestoreDatabaseId` : `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`
  - `vercel.json` inclut `{api/_server.cjs,firebase-applet-config.json}`.
- **Variables Vercel Production :** `FIREBASE_ADMIN_PROJECT_ID` et `FIREBASE_ADMIN_CLIENT_EMAIL` présentes (`CONFIGURED`, 12j).
- **Séparation Emulator / Production :** `FINOPS_EMULATOR_ONLY=true` évalué avant tout chemin cloud/ADC/WIF (`firebaseAdmin.ts:370`) ; aucun fichier clé JSON suivi dans Git.
- **Compatibilité Node.js 24 / Vercel :** `esbuild` compile `server.ts` vers `dist/server.cjs` et `api/_server.cjs` avec `--packages=external` ; aucune dépendance ADC locale en runtime Vercel lorsque WIF est complet. Validation runtime réelle sur Node 24 Vercel : **`NOT VERIFIED`**.

---

## 5. Résultat HMAC V2

- **Vercel Production (`vercel env ls production`) :** **`FORENSIC_HMAC_SECRET_V2` est `MISSING`** (ni `FORENSIC_HMAC_SECRET_V2` ni `FORENSIC_HMAC_SECRET` n'apparaissent dans les 29 variables Production).
- **Environnement local (`.env.local` / `.env.example`) :** également `MISSING` (fourni uniquement à la volée lors des tests émulateurs).
- **Comportement du code (`src/domains/accounting/security/FinancialAuditService.ts:53-120`) :**
  - `resolveStrictServerHmacSecret` exige une longueur minimale de `32` caractères (`MIN_HMAC_SECRET_LENGTH = 32`), sans aucun secret par défaut ni fallback faible.
  - En cas d'absence, lève `FinopsException("FORENSIC_SECRET_MISSING", ...)` (fail-closed) et bloque toute transaction `FinancialTransactionContext`.
  - `computeStrictHmacV2` utilise WebCrypto (`crypto.subtle.importKey` / `sign` HMAC-SHA256) sur un JSON canonique à clés triées.
- **Statut :** **`FAIL` (BLOQUANT)** en Production tant que `FORENSIC_HMAC_SECRET_V2` (>= 32 caractères) n'est pas configuré sur Vercel Production.

---

## 6. Résultat du contrôle Firestore Rules

- **SHA-256 observé sur `firestore.rules` :** `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A` — **conforme** au SHA-256 attendu (`PASS`).
- **`firebase.json` :** pointe vers `firestore.rules` sur la base nommée `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` (`.firebaserc` absent, `--project finopsht` requis au déploiement).
- **Déploiement Production :** non effectué (règles locales non encore poussées en Production).

---

## 7. Risque résiduel du scellement de paie (`PayrollRepository.sealCycleAtomic`)

- **Constat (`src/repositories/PayrollRepository.ts:693-734`) :** dans le chemin client, `MessageQueue.persistAndPublishWithBatch` écrit d'abord `payroll_cycles` (`status: "SEALED"`) et `payslips` (`status: "SEALED"`), puis appelle `LedgerRepository.batchSave` (`POST /api/ledger/bulk-import`).
- **Peut-elle produire un cycle partiellement scellé ?** **Oui** : si `persistAndPublishWithBatch` réussit et que `LedgerRepository.batchSave` échoue ensuite (erreur réseau, `FORENSIC_SECRET_MISSING`, rejet backend), l'UI (`PayrollEngine.tsx`) affiche bien une erreur et ne bascule pas son état local, mais `payroll_cycles/{id}` et `payslips/*` restent `SEALED` en base sans écritures `ledger_transactions`.
- **Classification & impact release :** Risque **MOYEN-ÉLEVÉ de cohérence métier** (non bloquant pour la sécurité de `ledger_transactions`, mais à documenter/accepter pour le release ou à migrer vers un endpoint atomique `POST /api/payroll/cycles/:id/seal` en P0-3).

---

## 8. État des tests et builds (preuves locales observées, aucune modification depuis P0-2.11)

- `P0211PayrollReversalSecurity.test.ts` : **PASS (5/5)** (et suite 11/11 fichiers, 111/111 tests avant correction lint mineure sur types).
- `e2e-p0211-emulator.ts` : **PASS (3/3)** ; `e2e-p029-emulator.ts` : **PASS (3/3)** ; `e2e-p028-emulator.ts` : **PASS (4/4)** ; `e2e-p027-emulator.ts` : **PASS (8/8)**.
- `npm run lint` (`tsc --noEmit`) : **PASS** (Exit code 0).
- `npm run build` (`vite build` + `esbuild server.ts`) : **PASS** (`dist/`, `dist/server.cjs`, `api/_server.cjs`).
- `git diff --check` : **PASS** (Exit code 0).

---

## 9. Matrice des contrôles

| Contrôle | Méthode / Commande | Preuve non sensible | Verdict | Bloquant |
|---|---|---|---|---|
| `FORENSIC_HMAC_SECRET_V2` Production | `vercel env ls production` + `FinancialAuditService.ts` | Absent des 29 variables Vercel Production ; code fail-closed (`FORENSIC_SECRET_MISSING`) | **FAIL** | **OUI** |
| Variables WIF Vercel Production | `vercel env ls production` | `GCP_PROJECT_NUMBER`, `GCP_SERVICE_ACCOUNT_EMAIL`, `GCP_WORKLOAD_IDENTITY_POOL_ID`, `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` présents | **PASS** | NON |
| Échange OIDC / IAM GCP WIF & runtime Node 24 | Lecture `firebaseAdmin.ts` (aucune exécution Production) | Impossible à tester en mode READ-ONLY sans déploiement/appel GCP | **NOT VERIFIED** | **OUI** (critère §7) |
| SHA-256 `firestore.rules` & config Firebase | `Get-FileHash firestore.rules -Algorithm SHA256`, `firebase.json` | `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A` | **PASS** | NON |
| Absence de voies actives Client SDK vers `ledger_transactions` | Audit P0-2.9, P0-2.10, P0-2.11 + scan statique | 0 écriture Client SDK dans `DataIntegrityDialog`, `DepartmentIntegrityService`, `PayrollService` | **PASS** | NON |
| Compilation & Build | `npm run lint`, `npm run build`, `git diff --check` | Exit code 0 (`dist/`, `dist/server.cjs`, `api/_server.cjs`) | **PASS** | NON |
| Scellement paie (`sealCycleAtomic`) | Lecture `PayrollRepository.ts:693-734` | Écritures `payroll_cycles`/`payslips` avant `LedgerRepository.batchSave` (risque cycle partiellement scellé) | **PARTIAL** | NON (risque métier documenté) |

---

## 10. Plan de déploiement contrôlé (NON EXÉCUTÉ)

1. **Prérequis bloquants :**
   - Ajouter `FORENSIC_HMAC_SECRET_V2` (secret aléatoire >= 32 caractères) dans Vercel Production (`vercel env add FORENSIC_HMAC_SECRET_V2 production`).
   - Sauvegarder les `firestore.rules` actives en Production (Console Firebase) et commiter/taguer l'état P0-1..P0-2.11 sur `main`.
2. **Déploiement Backend & Frontend Vercel (`https://finopsht.vercel.app`) en premier :**
   - Commande ultérieure : `vercel --prod` (ou push `main` via CI).
   - Vérification de compatibilité : s'assurer que les routes `/api/ledger/*`, `/api/cash/*`, `/api/transfers/*`, `/api/payroll/cycles/:cycleId/reverse` répondent (`401` sans token, `200`/`4xx` métier avec token, et aucune erreur `FORENSIC_SECRET_MISSING` ou `VERCEL_WIF_*` dans les logs Vercel).
3. **Déploiement des `firestore.rules` sur la base nommée exacte :**
   - Commande ultérieure : `firebase deploy --project finopsht --only firestore:rules` (cible `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`, SHA-256 `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A`).
4. **Vérifications post-déploiement en lecture seule :**
   - Charger les vues principales (`FinanceLedger`, `CashManagement`, `PayrollEngine`, `AuditConsole`) sans opération financière réelle.
   - Inspecter les logs Vercel et Firestore : 0 erreur `PERMISSION_DENIED` sur lectures autorisées, 0 erreur `FORENSIC_SECRET_MISSING`, 0 erreur `500` WIF.
5. **Critères d'arrêt immédiat :** toute erreur `FORENSIC_SECRET_MISSING`, `VERCEL_WIF_TOKEN_EXCHANGE_FAILED`, `500` répété sur `/api/*`, ou `PERMISSION_DENIED` bloquant un flux légitime.

---

## 11. Plan de rollback (NON EXÉCUTÉ)

1. **Rollback Firestore Rules (< 1 min, prioritaire) :** restaurer la révision précédente dans Console Firebase → Firestore → Rules → Historique des versions (ou redéployer `firestore.rules` du commit `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`).
2. **Rollback Frontend / Backend Vercel :** promouvoir le déploiement Vercel précédent (`vercel rollback`).
3. **Vérification post-rollback critique :** ne jamais laisser les nouvelles `firestore.rules` strictes actives si le frontend/backend est revenu à une version pré-P0-2 qui émettait encore des écritures Client SDK (toujours rollbacker les Rules **avant ou en même temps** que le rollback applicatif si nécessaire).

---

## 12. Liste précise des blocages

1. **`FORENSIC_HMAC_SECRET_V2` absent de Vercel Production (`FAIL`)** — bloque 100 % des écritures backend.
2. **Validation runtime WIF / IAM GCP & Node 24 sur Vercel Production (`NOT VERIFIED`)** — non vérifiable en audit READ-ONLY local.

---

## 13. Verdict final

- **Verdict :** **`NO_GO`**
- **Actions minimales pour lever le blocage :**
  1. Configurer `FORENSIC_HMAC_SECRET_V2` (>= 32 caractères) dans Vercel Production.
  2. Vérifier en lecture seule les permissions IAM du service account WIF sur GCP (`finopsht`) et effectuer un déploiement contrôlé Vercel **avant** `firebase deploy --project finopsht --only firestore:rules`.
