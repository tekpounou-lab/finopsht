# FINOPS V1 — PROCÉDURE REPRODUCTIBLE DE L'ENVIRONNEMENT DE VALIDATION

**Date :** 2026-12-08  
**Objectif :** Permettre l'exécution reproductible des Lots A–D (Emulators + HTTP authentifié `dist/server.cjs` + Playwright E2E) sur un poste autorisé ou un runner CI sans toucher à la Production.

---

## 1. Prérequis système (OpenJDK / Temurin 17+)

- **Windows (poste autorisé) :**
  `winget install EclipseAdoptium.Temurin.17.JDK` (puis ouvrir un nouveau terminal et vérifier `java -version`).
- **Linux / GitHub Actions CI :**
  `actions/setup-java@v4` avec `distribution: 'temurin'` et `java-version: '17'`.

---

## 2. Démarrage isolé des Emulators (`demo-finopsht-emulator`)

`firebase.json` configure déjà :
- Auth Emulator : `127.0.0.1:9099`
- Firestore Emulator : `127.0.0.1:8088`
*(Note : l'émulateur Storage ne doit être ajouté que si le téléversement binaire Firebase Storage est activé dans `KycService`.)*

Variables d'environnement strictes côté serveur local (`node dist/server.cjs`) :
```bash
FINOPS_EMULATOR_ONLY=true
FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
FIRESTORE_EMULATOR_HOST=127.0.0.1:8088
FIREBASE_ADMIN_PROJECT_ID=demo-finopsht-emulator
```

---

## 3. Exécution des tests Firestore Rules & HTTP authentifiés sur `node dist/server.cjs`

```bash
npm run build
npx firebase-tools emulators:exec --only auth,firestore --project demo-finopsht-emulator "npx vitest run src/tests/integration/FirestoreRulesIntegrity.test.ts src/tests/integration/Phase20FirestoreRuntimeSecurity.test.ts"
```
Puis exécuter le script HTTP authentifié contre `node dist/server.cjs` (avec jetons obtenus via `127.0.0.1:9099`) pour :
- `POST /api/governance/export` (`OWNER` / `SUPER_ADMIN` = 200, `MANAGER` / `AUDITOR` = 403, audit `forensic_logs`).
- `POST /api/accounting/periods/:periodKey/close` & `/reopen` + écriture rétroactive `POST /api/ledger/entries` (`409 ACCOUNTING_PERIOD_CLOSED`).
- `POST /api/kyc/submit` & `POST /api/kyc/:businessId/review`.

---

## 4. Exécution Playwright isolée (Desktop & Mobile) utilisant Chrome/Edge existants

Google Chrome (`C:\Program Files\Google\Chrome\Application\chrome.exe`) et Microsoft Edge (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`) sont déjà présents sur disque. Sans modifier `package.json`, un répertoire isolé hors dépôt (ex. `%TEMP%\finops-e2e`) peut installer `playwright-core` et pointer `executablePath` vers le binaire Chrome local :

```bash
mkdir %TEMP%\finops-e2e && cd %TEMP%\finops-e2e
npm init -y && npm install playwright-core
```
Dans le script E2E :
- `chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true })`
- Viewports : Desktop (`1440x900`) et Mobile (`390x844`) sur `http://127.0.0.1:3000`.
