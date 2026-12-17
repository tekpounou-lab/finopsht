# FINOPS ERP — PRODUCTION READINESS & CONTROLLED DEPLOYMENT REPORT

**Verdict obligatoire :** `BLOCKED — SECURITY OR FUNCTIONAL ISSUES`

**Date :** `2026-12-15T13:58:00-05:00`  
**Audit :** Strictement **READ-ONLY** (aucun fichier modifié, aucun merge, aucun commit, aucun push, aucun déploiement Firebase/Vercel, aucune écriture Firestore Production).

---

## 1. Résumé exécutif

Le commit `6ca32bc3a6f4c5edf38880d9c15dd745fa260663` (`feat(payroll): propagate GL sales volume to payroll pipeline`) poussé sur `origin/main` depuis Google AI Studio intègre **64 fichiers** couvrant intégralement les **4 modules Workspace Employee** (**Ma Paie**, **Finances**, **Ventes**, **Ma Présence**) ainsi que les remédiations de sécurité Gate 10 et Gate 12.

**Fait critique observé :** Vercel a **déjà auto-déployé** `6ca32bc` en Production (`dpl_2BknL9t2xJE3oMaYfZPATQhCtqSf`, `● Ready` sur `https://finopsht.vercel.app`, `/api/health` HTTP `200`). **Toutefois, la mise en production complète des 4 modules est actuellement BLOQUÉE par 3 écarts critiques d'infrastructure/sécurité et 1 étape de synchronisation/certification locale :**

1. **BLOCAGE P0 (Sécurité / Secret manquant) :** `BADGE_HMAC_SECRET` est **absent** de Vercel Production (`npx vercel env ls`). `BadgeAdminService.ts` bascule silencieusement sur `SESSION_SECRET` (réutilisation de clé entre sessions et badges QR) et possède un fallback éphémère en mémoire au lieu d'un échec fail-closed en production.
2. **BLOCAGE P0 (Firestore Rules non certifiées & non déployées) :** `firestore.rules` a été profondément durci dans `6ca32bc` (`isSelfEmployeeRecord`, `expense_claims`, `attendance_justifications`, `attendance_idempotency`, `employee_badges`, verrouillage écritures client sur 10+ collections), mais **n'est ni certifié dynamiquement sur Emulator** (Gate 12 `PARTIAL` faute de Java dans AI Studio — alors que **JDK 21** est disponible ici à `C:\Users\yjanvier\AppData\Local\Programs\jdk-21\bin\java.exe`), **ni déployé en Production**.
3. **BLOCAGE P0 (12 index composites manquants en Production) :** `6ca32bc` ajoute **12 nouveaux index composites** dans `firestore.indexes.json` (`52 → 64`), alors que Firestore Production ne dispose actuellement que des `52` index de Gate 5B-4. Les écrans **Finances**, **Ventes**, **Ma Présence** et **Settings** risquent des erreurs `FAILED_PRECONDITION` en Production tant que ces 12 index ne sont pas déployés et `READY`.
4. **BLOCAGE P1 (Synchronisation locale & validation locale non exécutée) :** Le dépôt local est à `f76d3df` (`1` commit derrière `origin/main` `6ca32bc`, `0` conflit, `0` collision). L'audit étant strictement READ-ONLY, `npm run lint`, `npx tsc --noEmit`, `npm run build` et `Gate12FirestoreRulesEmulator.test.ts` n'ont pas encore été exécutés localement sur `6ca32bc`.

---

## 2. Identité Git & état de synchronisation (Phase 1)

| Paramètre | Valeur vérifiée |
|---|---|
| Dépôt local réel | `C:\Users\yjanvier\Documents\finopsht\finopsht` |
| Branche active | `main` |
| Remote `origin` | `https://github.com/tekpounou-lab/finopsht.git` |
| `HEAD` local (inchangé) | `f76d3df17db5c67b76508af475338f2c66cfb95e` (Gate 6.2) |
| `origin/main` audité (via `git fetch origin main`) | **`6ca32bc3a6f4c5edf38880d9c15dd745fa260663`** (`feat(payroll): propagate GL sales volume to payroll pipeline`) |
| Avance / retard (`HEAD...origin/main`) | `0 ahead, 1 behind` (fast-forward propre possible) |
| Modifications locales non commitées / stagées | `0` modifié, `0` stagé |
| Collisions avec les fichiers non suivis locaux | **`0`** (`COLLISIONS_COUNT = 0`) |
| Fichiers modifiés/ajoutés dans `6ca32bc` | `64` fichiers (code applicatif, tests, `firestore.rules`, `firestore.indexes.json`, `.env.example`, rapports Gate 9/10/11/12) |

---

## 3. Résultats par module (Phase 2 — Audit d'intégration)

| Module Workspace Employee | Fichiers clés dans `6ca32bc` | Statut d'intégration | Blocage Production |
|---|---|---|---|
| **1. Ma Paie** | `WorkspacePayrollSimulator.ts`, `PayrollCalculationEngine.ts`, `PayrollService.ts`, `PayrollPolicyResolver.ts`, `TaxPolicyEngine.ts`, `CommissionEngine.ts`, `PayrollTaxConfigurationSection.tsx` | **Code intégré** (propagation volume ventes GL → paie, cohérence ONA/OFATMA, isolation `payroll_cycles` / `payslips` / `payroll_records` via `useRepositories.ts` & `BusinessContext.tsx`). | Dépend du déploiement des nouvelles `firestore.rules` (pour empêcher les lectures tenant-wide client par `EMPLOYEE`). |
| **2. Finances** | `MySalesAndExpensesSection.tsx`, `WorkspaceOperationsAdminService.ts`, `workspaceSettingsPolicy.ts`, `WorkspaceControlsSection.tsx`, `FinancialDashboard.tsx`, `types/workspace.ts` | **Code intégré** (notes de frais `expense_claims`, contrôles workspace backend, historique `workspace_settings_history`). | **BLOQUÉ en Production** : 3 index `expense_claims` + 1 index `workspace_settings_history` absents de Firestore Production + règles `expense_claims` non déployées. |
| **3. Ventes** | `MySalesAndExpensesSection.tsx`, `MetricsCards.tsx`, `LedgerRepository.ts`, `AnalyticsEngine.ts`, `DashboardShell.tsx` (`transactions={currentRole === "EMPLOYEE" ? [] : ledgerTransactions}`) | **Code intégré** (scoping strict des ventes employé, fin de fuite des transactions globales du tenant dans `<MyWorkspace>`). | **BLOQUÉ en Production** : 5 nouveaux index `ledger_transactions` (`employeeId`, `employee_id`, `employeeUid`, `createdBy`, `employeeEmail` + `date DESC`) absents de Firestore Production. |
| **4. Ma Présence** | `MyAttendanceSection.tsx`, `MyBadgeSection.tsx`, `InteractiveQrBadge.tsx`, `RecentClockIns.tsx`, `WelcomeBanner.tsx`, `MyWorkspace.tsx`, `attendanceCalculator.ts`, `manualOverrideCalculator.ts`, `ServerAttendanceService.ts`, `AttendanceAuthorizationService.ts`, `BadgeAdminService.ts`, `attendanceRoutes.ts`, `offlineSync.ts`, `useQRScanner.ts` | **Code intégré** (calculateur SSOT, vérification cryptographique serveur des badges QR, justificatifs `attendance_justifications`, idempotence `attendance_idempotency`). | **BLOQUÉ en Production** : `BADGE_HMAC_SECRET` absent sur Vercel ; 2 index `attendance_justifications` + 1 index `employee_badges` absents de Production ; règles non certifiées sur Emulator ni déployées. |

---

## 4. Résultats des tests et validations (Phase 3)

| Contrôle | Statut sur `6ca32bc` | Preuve / Détail |
|---|---|---|
| Suites Vitest documentées dans `6ca32bc` (AI Studio — Gate 10) | **Reporté PASS (externe)** | `319/319` tests ciblés rapportés dans `FINOPS_GATE10_CORRECTIVE_REMEDIATION_REPORT.md` (`139` Workspace/Sécurité + `180` Paie/Taxes/Commission). |
| Certification dynamique `Gate12FirestoreRulesEmulator.test.ts` | **NON EXÉCUTÉ (BLOQUANT)** | Non exécuté dans AI Studio (`java` absent). **Prêt à être exécuté ici** dès synchronisation fast-forward grâce à **JDK 21** (`C:\Users\yjanvier\AppData\Local\Programs\jdk-21\bin\java.exe`) + Firebase CLI `15.38.1`. |
| `npm run lint`, `npx tsc --noEmit`, `npm run build` en local sur `6ca32bc` | **NON EXÉCUTÉ (READ-ONLY)** | Le working tree local est volontairement resté sur `f76d3df` (interdiction de modification). Note : Vercel Production a compilé `6ca32bc` avec succès (`dpl_2BknL9t2xJE3oMaYfZPATQhCtqSf`, `1m 12s`, `λ api/index 16.13MB`). |

---

## 5. Audit de sécurité & configuration Production (Phase 4)

### Variables d'environnement Vercel (`npx vercel env ls` — noms uniquement, aucune valeur lue)
- **Présentes en Production :** `FORENSIC_HMAC_SECRET_V2`, `GCP_SERVICE_ACCOUNT_EMAIL`, `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID`, `GCP_WORKLOAD_IDENTITY_POOL_ID`, `GCP_PROJECT_NUMBER`, `FIREBASE_ADMIN_CLIENT_EMAIL`, `FIREBASE_ADMIN_PROJECT_ID`, `CSRF_SECRET`, `SESSION_SECRET`, `GEMINI_API_KEY`, `LOG_LEVEL`, `VITE_FIREBASE_*`, `VITE_SUPER_ADMIN_EMAIL`.
- **MANQUANTE EN PRODUCTION (BLOQUANT) :** **`BADGE_HMAC_SECRET`** (ajoutée dans `.env.example` et consommée par `BadgeAdminService.ts`).

### Risque cryptographique identifié dans `BadgeAdminService.ts`
- `getBadgeHmacSecret()` lit `BADGE_HMAC_SECRET || SESSION_SECRET || CSRF_SECRET`, puis génère un secret éphémère aléatoire en mémoire (`EPHEMERAL_BADGE_HMAC_SECRET`) si aucune variable n'est définie — ce qui ne répond pas à l'exigence **fail-closed** en production et réutilise actuellement `SESSION_SECRET` sur Vercel.

### Dérive Firestore Rules & Indexes Production (`finopsht` / `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`)
- **`firestore.rules` :** modifié dans `6ca32bc`, **non déployé** en Production et **non testé dynamiquement sur Emulator**.
- **`firestore.indexes.json` :** `64` index dans `6ca32bc` vs **`52` index en Production** → **12 index manquants en Production** :
  - `expense_claims` (3), `workspace_settings_history` (1), `ledger_transactions` (5), `attendance_justifications` (2), `employee_badges` (1).

---

## 6. Problèmes bloquants et non bloquants

### Bloquants (empêchent `PRODUCTION READY`)
1. **B-01 (`CRITICAL`) :** Provisionner un secret dédié `BADGE_HMAC_SECRET` (≥ 32 octets aléatoires) dans Vercel Production (et Preview) et durcir `getBadgeHmacSecret()` en fail-closed en production.
2. **B-02 (`HIGH`) :** Synchroniser le dépôt local en fast-forward (`f76d3df → 6ca32bc`) et exécuter la certification dynamique `firebase emulators:exec --only firestore "npx vitest run src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts"` avec JDK 21 + `npm run lint` + `npx tsc --noEmit` + `npm run build`.
3. **B-03 (`HIGH`) :** Déployer les **12 nouveaux index composites** (`--only firestore:indexes --project finopsht`) et vérifier **`64/64 READY`**.
4. **B-04 (`HIGH`) :** Après certification Emulator PASS, déployer les nouvelles **`firestore.rules`** (`--only firestore:rules --project finopsht`).

### Non bloquants
- **NB-01 :** Vérifier que l'erreur préexistante mentionnée en Gate 10 sur `VercelWifFirebaseAdmin.test.ts` n'a pas régressé après fast-forward.
- **NB-02 :** Vérifier les domaines autorisés Firebase Auth / OAuth dans la console Firebase (`finopsht.vercel.app`) pour les comptes employés.

---

## 7. Plan de release ordonné (Phase 5 — soumis à autorisation explicite)

1. **Commit cible :** `6ca32bc3a6f4c5edf38880d9c15dd745fa260663` (déjà déployé sur Vercel en `dpl_2BknL9t2xJE3oMaYfZPATQhCtqSf`, `https://finopsht.vercel.app`).
2. **Étape 1 — Sync locale & certification Emulator (Gate 13) :**
   - `git merge --ff-only origin/main` (0 collision confirmée).
   - Exécuter `Gate12FirestoreRulesEmulator.test.ts` sous Firestore Emulator avec `JAVA_HOME=C:\Users\yjanvier\AppData\Local\Programs\jdk-21`, puis `npx vitest run` sur les nouvelles suites Workspace/Attendance, `npm run lint`, `npx tsc --noEmit`, `npm run build`.
3. **Étape 2 — Provisionnement `BADGE_HMAC_SECRET` sur Vercel :**
   - Générer hors dépôt une clé aléatoire ≥ 32 octets (`openssl rand -hex 32`) et l'enregistrer via Vercel Dashboard / `vercel env add BADGE_HMAC_SECRET production` (puis redéploiement Vercel pour prise en compte).
4. **Étape 3 — Déploiement contrôlé des 12 nouveaux index Firestore :**
   - `npx firebase-tools deploy --only firestore:indexes --project finopsht` (sans `--force`), puis vérification `64/64 READY` via `firestore_list_indexes`.
5. **Étape 4 — Déploiement contrôlé des `firestore.rules` certifiées :**
   - `npx firebase-tools deploy --only firestore:rules --project finopsht` uniquement après `Gate12FirestoreRulesEmulator.test.ts` PASS.
6. **Étape 5 — Tests smoke post-déploiement (avec comptes de test contrôlés) :**
   - `GET /` & `GET /api/health` (HTTP 200).
   - Connexion `EMPLOYEE` : vérifier **Ma Paie** (simulateur + bulletins propres uniquement), **Finances** (soumission & lecture `expense_claims` sans `FAILED_PRECONDITION`), **Ventes** (ventes propres uniquement, zéro fuite tenant), **Ma Présence** (affichage badge QR, historique, justificatif) ; confirmer qu'un accès croisé vers un autre employé ou une écriture client directe retourne `PERMISSION_DENIED`.

---

## 8. Procédure de rollback

- **Frontend / API Vercel :** promouvoir immédiatement le déploiement Production sain précédent `dpl_36B9GpNbHzvv6hcce5ADjg5WJamX` (commit `f76d3df`, Gate 6.2) via Vercel Dashboard (`Promote to Production`) ou `vercel rollback`.
- **Firestore Rules :** restaurer immédiatement la version `firestore.rules` du commit `f76d3df` (`git checkout f76d3df -- firestore.rules` dans une branche/zone temporaire puis `firebase deploy --only firestore:rules --project finopsht`).
- **Firestore Indexes :** les 12 nouveaux index sont purement additifs (aucun des 52 index existants n'est modifié ou supprimé) — aucun rollback d'index n'est nécessaire en cas de retour arrière applicatif.
- **Données métier :** aucune migration destructive n'étant exécutée, aucun rollback de données n'est requis.

---

**Arrêt effectué.** En attente de votre autorisation explicite pour lancer l'Étape 1 (**fast-forward local `f76d3df → 6ca32bc` + certification dynamique Firestore Emulator Gate 13 avec JDK 21 + validations locales**).
