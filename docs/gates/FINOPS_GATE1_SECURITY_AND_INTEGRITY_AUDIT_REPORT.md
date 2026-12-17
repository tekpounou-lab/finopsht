# FINOPS ERP — GATE 1 : SECURITY AND INTEGRITY AUDIT REPORT

**Date :** 2026-12-14 15:55 (UTC-05:00)  
**Mode :** Audit STRICTEMENT READ-ONLY (aucune modification de fichier, aucun test/lint/build, aucun `git add`/`commit`/`push`/`fetch`, aucun déploiement, aucune écriture Production)

## VERDICT FINAL OBLIGATOIRE

**`FAIL — CRITICAL OR HIGH RISKS FOUND`**

- **0 CRITICAL**, **2 HIGH**, **3 MEDIUM**, **1 INFO / NOT_VERIFIED**.
- Aucune vulnérabilité critique ni régression de sécurité dans `firestore.rules` (le diff `39ce9ce..0cb4cb8` durcit au contraire `cash_movements`, `cash_closures` et `till_assignment_locks`).
- Toutefois, **2 risques HIGH** (écart de déploiement `firestore.rules` / `firestore.indexes.json` en Production et lacune confirmée sur le parcours iCloud/Apple + `emailVerified` à l'inscription) ainsi que l'exposition publique de `public/assets/aistudio/Paste_December_11__2026_-_10_18AM_7c775411` bloquent un passage sans condition.

---

## 1. PÉRIMÈTRE ET MÉTHODOLOGIE

- Inspection statique et lecture directe du code synchronisé à `0cb4cb84b97e24ee565101918abfa4f18e93eb4a`.
- Analyse des diffs Git `39ce9ce..0cb4cb8` sur `firestore.rules`, `firestore.indexes.json`, `package.json`, `package-lock.json` et `bun.lock`.
- Vérification des 6 lots (A à F), de la hiérarchie RBAC, des profils opérationnels, de l'anomalie AISTUDIO et des dépendances.
- Tous les constats sont tracés dans [`FINOPS_GATE1_RISK_REGISTER.md`](./FINOPS_GATE1_RISK_REGISTER.md).

---

## 2. ÉTAT GIT INITIAL ET FINAL (GATE 0)

| Contrôle | Valeur observée |
|---|---|
| **Chemin du dépôt** | `C:\Users\yjanvier\Documents\finopsht\finopsht` |
| **Branche active** | `main` (`## main...origin/main`) |
| **`git rev-parse HEAD`** | `0cb4cb84b97e24ee565101918abfa4f18e93eb4a` (exact) |
| **`git diff` / `git diff --cached`** | `0` ligne / `0` ligne (aucune modification suivie) |
| **Rapports non suivis antérieurs** | Tous préservés intacts (`7` `FINAYITI_*.md`, `6` `FINOPS_*.md`, `security/reports/finayiti-gap-analysis/p0-3-3-2/`) |

---

## 3. ANALYSE COMPLÈTE DE `firestore.rules` & MULTI-TENANT / RBAC

### 3.1 Diff `39ce9ce..0cb4cb8` sur `firestore.rules`
- **`cash_movements/{id}` (`L1326-L1330`) :** passage de règles client `create/update/delete` à **`allow create, update, delete: if false;`** (Server Admin SDK uniquement). **Durcissement confirmé, zéro régression.**
- **`cash_closures/{id}` (`L1332-L1336`) :** passage de règles client `create/update/delete` à **`allow create, update, delete: if false;`** (clôture unifiée via `/api/cash/sessions/close`). **Durcissement confirmé.**
- **`till_assignment_locks/{id}` (`L1338-L1340`) :** ajout de **`allow read, write: if false;`** (verrous d'unicité transactionnels Server Admin SDK uniquement). **Durcissement confirmé.**
- **Risque d'écart Production (`G1-03`, HIGH) :** Production exécute encore la révision `52e5ff4` de `firestore.rules` (qui autorisait encore des écritures client sur `cash_movements`/`cash_closures`) et ne dispose pas encore des deux index composites `payroll_cycles` ajoutés dans `firestore.indexes.json`.

### 3.2 Hiérarchie RBAC & Profils opérationnels (`src/domains/rbac/identityLifecyclePolicy.ts`)
- **Hiérarchie vérifiée (`L44-L60`) :** `OWNER: 100`, `ADMIN: 90`, `MASTER_HEAD_TELLER: 85`, `HEAD_TELLER: 80`, `MANAGER: 70`, `ACCOUNTANT: 65`, `SENIOR_TELLER: 50`, `JUNIOR_TELLER: 30`, `AUDITOR: 20` ; `SUPER_ADMIN` distinct et non assignable dans les flux tenant.
- **Séparation des droits (`L87-L160`) :** `ACCOUNTANT` et `AUDITOR` n'héritent ni des permissions `MANAGER`/`OWNER` ni d'écriture caisse ; `MASTER_HEAD_TELLER` et `HEAD_TELLER` ne reçoivent pas `transfer.approve` ; `AUDITOR` reste en lecture seule.
- **Profils opérationnels :** `vendeur`, `polyvalent`, `teller` uniquement ; `null` imposé lors de la sortie de `EMPLOYEE`/`TELLER` ; échec fermé sur profil inconnu.

---

## 4. ANALYSE DE L'ANOMALIE AISTUDIO (`G1-01`, MEDIUM)

- **Fichier :** `public/assets/aistudio/Paste_December_11__2026_-_10_18AM_7c775411` (`884` lignes).
- **Origine et contenu :** cahier des charges / prompt interne en français pour *Till Management V2* collé depuis Google AI Studio le 11 déc. 2026.
- **Utilisation dans l'application :** **aucune référence** dans `src/`, `server.ts` ou `index.html`.
- **Scan secrets / PII / chemins locaux :** **aucune clé API, aucun token, aucun chemin `C:\Users`, aucun email réel** détecté (la ligne `855` contient uniquement la phrase « Aucun changement de secrets. »).
- **Risque confirmé :** placé dans `public/`, ce fichier est copié dans `dist/` par Vite et exposé publiquement en HTTPS en Production. À supprimer lors du Gate 2.

---

## 5. RÉSULTATS DÉTAILLÉS DES LOTS A À F

- **LOT A — Firestore Quota Optimization & Payroll Lock (`PayrollLockService.ts`, `FirestoreReadTelemetry.ts`, `firestore.indexes.json`) :**
  - Conforme : `PAYROLL_LOCK_MAX_COMPLETE = 100`, sentinelle `limit(101)`, requêtes parallèles multi-schémas `business_id` et `businessId`, erreur explicite de troncature (`createTruncationError`, jamais mise en cache), cache tenant-isolé 30s invalidé par `EventBus` + `BroadcastChannel`, fail-closed sur quota/index/permission/réseau. Dépend des 2 index `payroll_cycles` non encore déployés en Production (`G1-03`).
- **LOT B — Changement d'email & Invitations (`UserEmailSyncAdminService.ts`, `UserEmailSyncClient.ts`) :**
  - Conforme : ancre UID immuable (`updateUser`, jamais `createUser`), unicité email, synchronisation atomique Auth / `memberships` / `users` / `employees`, révocation atomique des invitations obsolètes (`INVITATION_SUPERSEDED` / `INVITATION_REVOKED`), `emailVerified: false` + `revokeRefreshTokens`, pas de token en clair dans les logs.
- **LOT C — Identité, Rôles, Inscription & iCloud/Apple (`G1-02`, HIGH) :**
  - Cycle lifecycle identité/rôle/invitation (`IdentityLifecycleAdminService.ts`, `identityLifecyclePolicy.ts`, `IdentityContext.tsx`) solide côté serveur.
  - **Constatation HIGH sur iCloud/Apple (`UnifiedAuthPortal.tsx:L212-L265`, `src/lib/firebase.ts:L219-L229`) :** aucun fournisseur OAuth Apple (`OAuthProvider("apple.com")`) n'est implémenté (seul `googleProvider` existe). Le flux iCloud repose sur `createUserWithEmailAndPassword` (`id="btn-quick-icloud"`), qui crée un compte avec `emailVerified: false` puis redirige immédiatement via `onLoginSuccess` sans appeler `sendEmailVerification`, créant un blocage potentiel lors de l'acceptation d'invitation qui exige `emailVerified === true`.
- **LOT D — Dérogation manuelle de pointage (`manualOverrideCalculator.ts`, `ServerAttendanceService.ts`, `AttendanceOverrideDialog.tsx`) :**
  - Conforme en revue statique : fuseau métier (`America/Port-au-Prince`), gestion des quarts de nuit, validation stricte sans invention de pointages, justification obligatoire, idempotence et respect du verrouillage de paie.
- **LOT E — Firebase Admin & WIF (`firebaseErrorClassifier.ts`) :**
  - Conforme en revue statique : classification granulaire (`WIF_FAILURE`, `CREDENTIALS_UNAVAILABLE`, `FIREBASE_ADMIN_INIT_ERROR`, `RESOURCE_EXHAUSTED`, `PERMISSION_DENIED`, `NETWORK_ERROR`), masquage des clés privées/JWT/Bearer (`sanitizeErrorMessageForLogs`), fail-closed `503`/`429`. WIF Production sur `0cb4cb8` reste **`NOT_VERIFIED`** (`G1-06`).
- **LOT F — Till Management V2 & Unified Operational Cashier (`CashContainerAdminService.ts`, `TillStatementService.ts`, `TellerTransactionEngine.ts`) :**
  - Points conformes : solde basé exclusivement sur les transactions `POSTED`, protection contre l'injection CSV (`escapeCsvCell` sur `=`, `+`, `-`, `@`, tab, CR), Maker-Checker, restriction `MASTER_HEAD_TELLER` sur `transfer.approve`.
  - **Constatation MEDIUM (`G1-04`) :** surcharge sémantique du compte `1910` (utilisé à la fois comme compte de transfert interne dans `CashContainerAdminService.ts:L1615-L1620` et comme `VARIANCE_OVERAGE_1910` dans `TillStatementService.ts:L373-L375`), et existence réelle des comptes `1910`/`2910` dans les plans comptables Production **`NOT_VERIFIED`**.

---

## 6. ANALYSE DES DÉPENDANCES (`G1-05`, MEDIUM)

- **`package.json` :** inchangé entre `39ce9ce` et `0cb4cb8` (aucun script `postinstall` ajouté).
- **`bun.lock` :** `firebase` mis à jour `^12.13.0` → `^12.19.0` sans mise à jour correspondante dans `package.json`.
- **`package-lock.json` :** régénéré sous Linux x64 (`1327` lignes modifiées), supprimant les bindings optionnels Windows (`@rolldown/binding-win32-x64-msvc`) et macOS — risque d'échec `npm ci` sur poste Windows/macOS.
- **`.puppeteerrc.json` :** ajouté avec `{"skipDownload": true}` (inoffensif, évite le téléchargement binaire Chromium).

---

## 7. LIMITES DE L'AUDIT

- Audit strictement statique READ-ONLY : aucun test Vitest, aucun `npm run lint`, aucun `npm run build`, aucun test Emulator ni test authentifié Production n'ont été exécutés sur `0cb4cb8` durant ce Gate 1.
- La disponibilité réelle WIF Production, le plan comptable Production (`1910`/`2910`) et le parcours navigateur E2E restent `NOT_VERIFIED`.
