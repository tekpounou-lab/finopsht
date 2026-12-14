# FINOPS ERP — RAPPORT DE DIAGNOSTIC HTTP 503 FIREBASE ADMIN, VALIDATION VERCEL WIF & DURCISSEMENT FAIL-CLOSED

**Date :** 2026-12-14  
**Périmètre ciblé :**
1. `GET /api/cash/tills/:tillId/balance`
2. `GET /api/attendance/employees/search`
3. Comportement UI fail-closed associé (`TillSessionModal`, `AttendanceOverrideDialog`, `safeFetchJson`)

**Projet Firebase cible :** `finopsht` (Numéro : `231531725507`)  
**Base Firestore nommée :** `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`  
**Fédération Vercel WIF attendue :** Pool `vercel-finops` / Provider `vercel-finops` / Service Account `finops-backend-sa@finopsht.iam.gserviceaccount.com`

---

## A. RÉSUMÉ DU DIAGNOSTIC

Les erreurs **HTTP 503** observées dans l'aperçu AI Studio sur `GET /api/cash/tills/:tillId/balance` et `GET /api/attendance/employees/search` proviennent principalement d'une **limitation d'isolation IAM/credentials propre au conteneur d'aperçu AI Studio**, amplifiée par l'interception HTML du proxy d'aperçu — mais l'audit a également mis en évidence **5 défauts réels de classification d'erreurs et de comportement fail-closed** dans le backend et le frontend, désormais corrigés sans affaiblir la sécurité.

### Preuve empirique dans le conteneur AI Studio (`localhost:3000`)
- `GET /api/health` → **HTTP 200** JSON (`status: "ok"`). Les routes Express sont bien montées.
- `GET /api/cash/tills/till_1/balance` et `GET /api/attendance/employees/search` **sans jeton** → **HTTP 401** (`UNAUTHORIZED`).
- Avec jeton invalide (`Bearer invalid_test_token`) → **HTTP 401** (`INVALID_TOKEN`).
- Sonde directe `resolveFirebaseAdminConfig(process.env)` dans AI Studio :
  - `K_SERVICE = "ais-dev-hdyxvfznomsqrgf3tglegt"` (préfixe `ais-`, donc `isCloudRun = false` dans `src/lib/firebaseAdmin.ts:462`), `VERCEL = null`, aucune variable WIF (`GCP_*`) ni clé statique configurée → bascule vers `runtime: "local"`, `credentialSource: "local_adc_fallback"`.
- Sonde directe `getAdminFirestore().collection("users").doc("__probe_check__").get()` dans le conteneur :
  - Rejet gRPC réel **`7 PERMISSION_DENIED: Missing or insufficient permissions.`** (le compte ADC par défaut du conteneur AI Studio n'a pas de rôle IAM Firestore sur `finopsht`).
- Dans `authenticateToken`, la vérification de signature JWT (`verifyIdTokenWithRevocationFallback`) fonctionne avec la clé publique Google, mais l'étape suivante (`firestore.collection("users").doc(uid).get()`) échoue sur ce `7 PERMISSION_DENIED` et retourne **HTTP 503 `AUTH_VERIFICATION_UNAVAILABLE`**. Le proxy inverse AI Studio intercepte les réponses 503 ou transitions serveur et sert parfois une page HTML `<title>Starting Server...</title>`, capturée côté client par `safeFetch.ts`.

---

## B. MATRICE DES ENVIRONNEMENTS

| Critère | AI Studio Preview (observé) | Local Dev (`server.ts` / Vitest) | Vercel WIF (attendu / non exécuté ici) |
|---|---|---|---|
| **Variables runtime** | `K_SERVICE=ais-...`, `VERCEL` absent, `GCP_*` absents | `.env.local` / mocks Vitest ou émulateurs | `VERCEL=1`, `GCP_PROJECT_NUMBER=231531725507`, `GCP_WORKLOAD_IDENTITY_POOL_ID=vercel-finops`, `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID=vercel-finops`, `GCP_SERVICE_ACCOUNT_EMAIL=finops-backend-sa@finopsht.iam.gserviceaccount.com` |
| **Résolution `firebaseAdmin.ts`** | `runtime="local"`, `credentialSource="local_adc_fallback"` | `local_adc_fallback`, `service_account` local ou `emulator_only` | `runtime="vercel"`, `credentialSource="vercel_wif"` (`GrpcCompatibleWifAuthClient` + `@google-cloud/firestore`) |
| **Base Firestore nommée** | `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` | Idem | Idem (jamais `(default)`) |
| **Comportement observé** | `401` si non auth ; `503` dès le check `users/{uid}` (gRPC `7 PERMISSION_DENIED` ADC) ; proxy HTML `<title>Starting Server...</title>` possible | `200`/`401`/`403`/`404`/`429`/`503` vérifiés par tests automatisés sur routes Express réelles | À valider en lecture seule sur déploiement Vercel configuré avec OIDC WIF |
| **Exécuté en live ?** | **OUI** (sondes HTTP & Admin SDK exécutées) | **OUI** (Vitest + Express réel + build `api/_server.cjs`) | **NON** (aucun jeton OIDC Vercel disponible dans AI Studio) |

---

## C. ANALYSE DÉTAILLÉE DES 2 ROUTES

### 1. `GET /api/cash/tills/:tillId/balance` (`server.ts` → `CashContainerAdminService.getTillBalance`)
- **Routage Express :** Monté dans `createApp()` avec `authenticateToken`.
- **Sécurité & Isolation :**
  - Authentification JWT + vérification état compte/tenant dans Firestore (`authenticateToken`).
  - `CashContainerAdminService.authorizeTillRead` vérifie l'existence de la caisse (`404 TILL_NOT_FOUND`), l'isolation multi-tenant (`403 FORBIDDEN_TENANT_ACCESS`), la matrice RBAC (`TILL_READ_ROLES`), le périmètre succursale (`403 FORBIDDEN_BRANCH_ACCESS`) et la propriété guichetier (`403 TILL_ASSIGNED_TO_ANOTHER_TELLER`).
  - Le calcul `computeTillLedgerBalance` agrège uniquement les écritures GL `POSTED` par `currency` et les transferts sortants `PENDING_APPROVAL`. En cas d'erreur, **aucun `0` fictif n'est jamais retourné**.
- **Corrections apportées :**
  - Les lectures Firestore `cash_tills/{tillId}` et `employees/{assignedId}` dans `authorizeTillRead` sont désormais protégées et classifiées ; auparavant, un `7 PERMISSION_DENIED` ou `8 RESOURCE_EXHAUSTED` brut échappait au `try/catch` avec un code numérique `7`/`8`, tombant à tort dans `400 Bad Request` via `mapCashContainerErrorToStatus`.
  - Le gestionnaire de route et `mapCashContainerErrorToStatus` mappent explicitement `FIRESTORE_PERMISSION_DENIED` (`503`), `WIF_AUTH_FAILED` / `VERCEL_WIF_*` (`503`), `FIREBASE_ADMIN_CREDENTIALS_UNAVAILABLE` (`503`), `FIREBASE_ADMIN_INIT_ERROR` (`503`), `NETWORK_UNAVAILABLE` (`503`), et `FIRESTORE_QUOTA_EXCEEDED` (`429`), avec journalisation assainie sans secrets.

### 2. `GET /api/attendance/employees/search` (`src/routes/attendanceRoutes.ts` → `ServerAttendanceService.searchEmployeesForOverrideWithAdmin`)
- **Routage Express :** Monté sous `/api/attendance/employees/search` via `attendanceRouter` avec `authenticateToken`.
- **Sécurité & Isolation :**
  - `authorizeAttendanceAction` vérifie le rôle (`OVERRIDE_FORBIDDEN_FOR_ROLE` en `403` pour `AUDITOR`, `SUPERVISOR`, `JUNIOR_TELLER`, etc.), l'isolation tenant (`403 CROSS_TENANT_ATTENDANCE_DENIED`) et le périmètre succursale pour `MANAGER`.
  - Recherche paginée par curseur (`startAfter`), bornée, avec recherche directe exacte par ID, email ou matricule, et prise en charge propre d'une requête vide (`q=`) ou sans correspondance (`employees: [], totalMatched: 0`).
- **Corrections apportées :**
  - Les sous-requêtes de recherche directe (`doc(rawQuery)`, `email`, `matricule`, sous-collection legacy) ne masquent plus les erreurs d'infrastructure WIF / credentials / réseau (`isInfrastructureBackendError(err)`).
  - `mapFirestoreRuntimeError` et `handleAttendanceRouteError` classifient les erreurs WIF, credentials absents, initialisation Admin SDK, `permission-denied`, `resource-exhausted` et erreurs réseau en HTTP `503` structuré (`{ success: false, error, code, category, message }`) plutôt qu'en `500 INTERNAL_SERVER_ERROR` ou `ATTENDANCE_PERSISTENCE_FAILED`.

---

## D. ANALYSE DU COMPORTEMENT UI FAIL-CLOSED

### 1. `TillSessionModal.tsx` & `TillSessionEngine.getTillBalance`
- Lorsque `GET /api/cash/tills/:tillId/balance` échoue (HTTP 503 backend, proxy 503 HTML, WIF, quota ou réseau) :
  - `authoritativeBalance` reste `null` et `expectedClosingCents` reste `null` (jamais `0`, jamais `till.balance_cents`).
  - L'UI affiche explicitement **`Solde indisponible`** dans le champ de solde attendu et dans le bandeau d'erreur (`Solde indisponible — Clôture bloquée par sécurité [CODE]`).
  - Le bouton `Valider le Billetage & Clôturer` et `handleCloseSession` restent strictement désactivés/bloqués (`!hasAuthoritativeBalance || expectedClosingCents === null`).

### 2. `AttendanceOverrideDialog.tsx`
- **Anomalie fail-closed corrigée :** Auparavant, même lorsque `/api/attendance/employees/search` retournait `503`, `displayedEmployees` fusionnait `localCompanyEmployees` sans blocage de sélection, et `canPrepareSubmit` ne vérifiait ni `!searchError` ni `!recordLoadError`, permettant potentiellement de soumettre depuis une liste locale non vérifiée.
- **Durcissement appliqué :**
  - Distinction stricte entre résultats vérifiés serveur (`isServerVerified: true`) et aperçu local (`isServerVerified: false`).
  - Lorsque la recherche serveur réussit (`!searchError`), seuls les résultats serveur sont affichés dans la liste.
  - Lorsque la recherche serveur est indisponible (`searchError`), un bandeau explicite avertit l'opérateur (`Service de recherche serveur indisponible [CODE] — Écriture bloquée (fail-closed)`), la liste locale éventuelle est marquée `NON VÉRIFIÉ SERVEUR` en lecture seule avec sélection désactivée.
  - Le garde partagé `canAllowAttendanceOverrideCommit` bloque la préparation, la confirmation et l'écriture (`POST /api/attendance/override`) tant que `searchError` ou `recordLoadError` est présent ou que `serverRecordVerified === false`.

### 3. `safeFetch.ts`
- Introduction de `SafeFetchError` (sous-classe d'`Error`) portant `status`, `code`, `category` (`PREVIEW_PROXY_503`, `NETWORK_ERROR`, `CREDENTIALS_UNAVAILABLE`, `FIREBASE_ADMIN_INIT_ERROR`, `WIF_FAILURE`, `PERMISSION_DENIED`, `RESOURCE_EXHAUSTED`, `BUSINESS_ERROR`, `HTTP_ERROR`) et `isPreviewProxy503` sans casser les messages existants.

---

## E. ANOMALIES IDENTIFIÉES ET CORRECTIONS APPLIQUÉES

| ID | Localisation | Problème identifié | Correction appliquée |
|---|---|---|---|
| **G1** | `serverAuthMiddleware.ts` | `mapTokenErrorToResponse` classait les erreurs WIF (`VERCEL_WIF_*`, `FIREBASE_ADMIN_INVALID_WIF_CONFIG`) en `401 INVALID_TOKEN` ; les `catch (dbErr)` Firestore ne distinguaient pas WIF / credentials / `permission-denied` / `resource-exhausted` / réseau. | Ajout de `src/lib/firebaseErrorClassifier.ts` (avec rédaction de secrets/JWT) + classification structurée en `503` conservant `error: "ADMIN_AUTH_UNAVAILABLE"` / `"AUTH_VERIFICATION_UNAVAILABLE"` tout en exposant `code` et `category`. |
| **G2** | `CashContainerAdminService.ts`, `server.ts` | `authorizeTillRead` n'encadrait pas les lectures `cash_tills` et `employees` ; gRPC `7`/`8` pouvait tomber dans `400 Bad Request` dans `mapCashContainerErrorToStatus`. | Encadrement des lectures dans `authorizeTillRead` et utilisation de `mapCashInfrastructureError` + `respondCashContainerRouteError` (`503` infra / `429` quota / `403` RBAC / `404` introuvable). |
| **G3** | `ServerAttendanceService.ts`, `attendanceRoutes.ts` | Les sous-lookups de recherche pouvaient avaler les erreurs WIF/réseau et `handleAttendanceRouteError` renvoyait `500` si `getAdminFirestore()` échouait avant le service. | Propagation via `isInfrastructureBackendError` + classification dans `mapFirestoreRuntimeError` et `handleAttendanceRouteError` vers `503` + `category`. |
| **G4** | `AttendanceOverrideDialog.tsx` | Risque de sélection et soumission depuis le fallback local `localCompanyEmployees` lorsque la recherche ou consultation serveur est `503`. | Marquage `isServerVerified`, blocage de sélection en mode dégradé, badge `NON VÉRIFIÉ SERVEUR`, vérification obligatoire de `serverRecordVerified` dans `canAllowAttendanceOverrideCommit`. |
| **G5** | `TillSessionModal.tsx`, `safeFetch.ts` | Libellé `"Indisponible"` au lieu de `"Solde indisponible"`, `expectedClosingCents` mis à `0` en état dégradé, et perte de `code`/`category` dans `safeFetchJson`. | Libellé explicite `"Solde indisponible"`, `expectedClosingCents: number \| null`, et `SafeFetchError` typée avec détection explicite `PREVIEW_PROXY_503`. |

---

## F. PROCÉDURE DE VALIDATION VERCEL / WIF (LECTURE SEULE)

> **Important :** Aucun test live Vercel WIF n'a été exécuté depuis ce conteneur AI Studio. Effectuer les vérifications suivantes en **lecture seule** sur l'environnement Vercel configuré avec WIF :

1. **Vérifier les variables d'environnement Vercel (Serverless Runtime) :**
   - `VERCEL=1`
   - `GCP_PROJECT_NUMBER=231531725507`
   - `GCP_WORKLOAD_IDENTITY_POOL_ID=vercel-finops`
   - `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID=vercel-finops`
   - `GCP_SERVICE_ACCOUNT_EMAIL=finops-backend-sa@finopsht.iam.gserviceaccount.com`
   - `FIREBASE_ADMIN_PROJECT_ID=finopsht`
   - Vérifier que **Vercel OIDC** est activé dans le projet Vercel et que `finops-backend-sa@finopsht.iam.gserviceaccount.com` possède `roles/datastore.user` (ou équivalent moindre privilège sur `finopsht`) et `roles/iam.workloadIdentityUser` lié au pool `vercel-finops`.
2. **Contrôle non authentifié & santé (`GET`) :**
   - `GET https://<vercel-domain>/api/health` → doit retourner `200 { "status": "ok" }`.
   - `GET https://<vercel-domain>/api/cash/tills/<tillId>/balance` sans header `Authorization` → doit retourner `401 UNAUTHORIZED` (jamais `503` ni `200`).
   - `GET https://<vercel-domain>/api/attendance/employees/search?q=` sans header `Authorization` → doit retourner `401 UNAUTHORIZED`.
3. **Contrôle authentifié en lecture seule (`GET` avec Bearer ID token d'un utilisateur test autorisé) :**
   - `GET https://<vercel-domain>/api/cash/tills/<tillId>/balance?businessId=<bizId>` → vérifier `200 OK`, présence de `ledger_balance`, `pending_reserved`, `available_balance`, `business_date`, **zéro 503**.
   - `GET https://<vercel-domain>/api/attendance/employees/search?q=<nom>&businessId=<bizId>` → vérifier `200 OK`, résultats scopés au tenant uniquement, **zéro 503**.
   - Vérifier les logs Vercel Functions : confirmer `[Firebase Admin] App initialized (vercel/vercel_wif) for project: finopsht` sans aucune fuite de jeton OIDC ni clé privée.
4. **Contrôle des cas refusés en lecture seule (`403` / `404`) :**
   - Tester un `businessId` d'un autre tenant → confirmer `403`.
   - Tester `tillId` inexistant → confirmer `404 TILL_NOT_FOUND`.

---

## G. LISTE DES FICHIERS MODIFIÉS / CRÉÉS

### Fichiers créés
- `src/lib/firebaseErrorClassifier.ts` — Classificateur centralisé sans fuite de secrets (`CREDENTIALS_UNAVAILABLE`, `FIREBASE_ADMIN_INIT_ERROR`, `WIF_FAILURE`, `PERMISSION_DENIED`, `RESOURCE_EXHAUSTED`, `NETWORK_ERROR`, `BUSINESS_ERROR`).
- `src/tests/unit/security/FirebaseAdminWifApiAvailability.test.ts` — Suite dédiée de 12 scénarios couvrant tous les cas backend, WIF, RBAC, isolation multi-tenant, quota, réseau, proxy 503 et UI fail-closed.
- `FINOPS_FIREBASE_ADMIN_WIF_API_AVAILABILITY_REPORT.md` — Présent rapport.

### Fichiers modifiés
- `src/modules/workflow/approval/serverAuthMiddleware.ts`
- `src/domains/cash/services/CashContainerAdminService.ts`
- `server.ts`
- `src/domains/attendance/ServerAttendanceService.ts`
- `src/routes/attendanceRoutes.ts`
- `src/utils/safeFetch.ts`
- `src/components/cash/TillSessionModal.tsx`
- `src/components/attendance/AttendanceOverrideDialog.tsx`

---

## H. RÉSULTATS DE VALIDATION (TYPECHECK, BUILD & TESTS)

Exécutions réalisées après la dernière modification de code :

1. **TypeScript (`tsc --noEmit` via `lint_applet`) :** **PASS** (`0` erreur).
2. **Build complet (`npm run build` via `compile_applet` — Vite + `dist/server.cjs` + `api/_server.cjs`) :** **PASS**.
3. **Tests Vitest ciblés et non-régression (`--maxWorkers=1`) :**
   - `src/tests/unit/security/FirebaseAdminWifApiAvailability.test.ts` : **12 / 12 PASS**.
   - `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts` : **15 / 15 PASS**.
   - `src/tests/unit/security/ManualAttendanceOverrideP0.test.ts` : **20 / 20 PASS**.
   - `src/tests/unit/security/ManualAttendanceOverrideFinalGate.test.ts` : **17 / 17 PASS**.
   - `src/tests/unit/cash/TillManagementV2Comprehensive.test.ts` : **PASS** (inclus dans les 33 tests réussis du batch Cash).
   - `src/tests/unit/security/InvitationAcceptanceP0.test.ts` : **PASS**.
   - `src/tests/unit/security/InvitationPostAcceptResolution.test.ts` : **6 / 6 PASS**.
   - `src/tests/unit/cash/CashDialogAndStatementResilience.test.tsx` : **PASS**.
   - *Suites legacy comportant des échecs préexistants non liés à cette intervention :*
     - `PhaseD3TillClosureSecurityAndIntegrity.test.ts` : 7 échecs préexistants (`TillSessionEngine.closeSession` migré vers `/api/cash/sessions/close` sans mock `fetch` dans ce test historique).
     - `P2RbacCashSecurityRemediation.test.ts` : tous les tests `F-04` (`authenticateToken`, `authenticateIdentityOnly`, `verifyServerEmployeeOperationalProfile`) ont **PASS** ; 4 échecs préexistants hors périmètre sur `F-05`/`F-07` (`CashTransferEngine` migré vers `/api/transfers/internal/*`) et `F-09` (`firestore.rules` durci).

---

## I. VERDICT FINAL

### **READY WITH BLOCKERS**

**Justification :**
- **Ce qui est validé localement :** Le routage Express, la sécurité RBAC/multi-tenant, la configuration WIF (`vercel_wif`), la classification granulaire sans fuite de secrets des erreurs Admin/WIF/Firestore/Réseau/Quota/Proxy 503, et le verrouillage fail-closed strict de `TillSessionModal` (`Solde indisponible`) et `AttendanceOverrideDialog` (aucune écriture sur fallback local) sont implémentés, compilés (`tsc --noEmit` + `npm run build` + `api/_server.cjs`) et validés par tests automatisés.
- **Bloqueur environnemental restant (non résoluble dans AI Studio) :** Dans le conteneur d'aperçu AI Studio, les routes Admin SDK continuent légitimement de retourner `503` (ADC sans rôle IAM sur `finopsht`), et la validation réseau en direct avec un véritable jeton OIDC Vercel WIF n'a pas encore été exécutée sur l'environnement Vercel déployé (voir Section F).
