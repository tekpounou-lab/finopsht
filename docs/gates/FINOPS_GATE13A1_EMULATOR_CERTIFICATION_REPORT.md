# FINOPS ERP — GATE 13A.1 : FIRESTORE EMULATOR CERTIFICATION REPORT

**Date :** 15 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**Commit de référence (`HEAD`) :** `6ca32bc3a6f4c5edf38880d9c15dd745fa260663`  
**Verdict :** **`GATE 13A.1 PASS`**

---

## 1. Synthèse exécutive

La certification dynamique des Firestore Security Rules introduites en Gate 12 (`src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts`) a été entièrement débloquée et validée sur **Firestore Emulator réel** sous **OpenJDK 21** et **Firebase CLI 15.38.1**.

- **Tests Firestore Rules Emulator exécutés en direct :** **2/2 PASS** (`0 skipped`, `0 failed`).
- **Suites sécurité connexes non-régression :** **14/14 PASS** (`Gate12AttendanceSecurityAndAntiSpoofing.test.ts` 9/9 + `P025FirestoreFinancialRules.test.ts` 5/5).
- **Compilation TypeScript (`npx tsc --noEmit`) :** **PASS** (code 0).
- **Build production (`npm run build`) :** **PASS** (code 0 — Vite + `dist/server.cjs` + `api/_server.cjs`).
- **Périmètre de modification :** exclusivement `src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts` (`+38 / -7`). Aucune modification de `firestore.rules`, `firestore.indexes.json`, services métier ou configuration Firebase. Aucun commit, push ou déploiement effectué.

---

## 2. Diagnostic des causes racines (Phase 1)

### Cause racine n° 1 — Blocage / timeout de `initializeTestEnvironment()`

Dans la version initiale de `src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts` :

1. **`host` et `port` non transmis explicitement** à `initializeTestEnvironment({ projectId, firestore: { rules } })`, alors que le test de référence fonctionnel `src/tests/emulator/firestoreRules.test.ts` les déclare explicitement. Sous Node.js `v24.11.1` / Windows, l'auto-découverte gRPC/HTTP2 provoquait une rupture de socket observée dans `firestore-debug.log` (`Detected HTTP/2 connection` → `SocketException: Connection reset`) et un blocage de 60 s dans `beforeAll`.
2. **Temps de compilation JVM à froid de `firestore.rules`** : le fichier `firestore.rules` mesure **132 845 octets**. La mesure isolée (via `initializeTestEnvironment` avec `host: "127.0.0.1"`, `port: 8088`) a démontré un chargement réel réussi en **19 658 ms** à froid — supérieur au timeout par défaut de Vitest (`10 000 ms`) pour les hooks `beforeAll`.

### Cause racine n° 2 — Fixture `users/uid_emp1` incomplète pour l'évaluation dynamique `list`

Une fois le harnais réparé et les règles réellement évaluées par l'émulateur :

- Toutes les assertions single-document (`get`, `set`, `update`, `delete`) du Test 1 et l'intégralité du Test 2 (`denies unverified email matching on self records`) ont réussi immédiatement.
- Seule la requête `list` (L149–157 : `where("business_id", "==", "biz_a"), where("employeeId", "==", "emp1")`) a échoué avec `evaluation error at L1802:22 for 'list'`.
- **Analyse exacte dans `firestore.rules` (L308–337, L1802) :**
  - `getActorEmployeeId()` résout `request.auth.token.employeeId` (ou `employee_id`), sinon `users/{uid}.employeeId` (ou `employee_id`).
  - `isSelfEmployeeRecord(data)` autorise `where("employeeId", "==", empId)` uniquement si `empId != ''`.
  - Le seed `users/uid_emp1` du fichier de test ne renseignait pas `employeeId: "emp1"` (et le contexte d'authentification de test ne portait pas le claim `employeeId`). `getActorEmployeeId()` retournait donc `""` et l'évaluateur symbolique de requête `list` de Firestore refusait légitimement la requête.

> **Note opérationnelle Production (à conserver en référence) :** ce comportement dynamique confirme que les règles Production exigent effectivement la présence de `employeeId` sur le document `users/{uid}` (ou dans les custom claims JWT) pour qu'un utilisateur de rôle `EMPLOYEE` puisse exécuter des requêtes `list` filtrées par `employeeId` sur `attendance_records`.

---

## 3. Correctif appliqué (Phase 2)

**Unique fichier modifié :** `src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts` (`+38 / -7`).

Modifications ciblées strictement limitées au harnais et aux fixtures de test :

1. Ajout d'un helper `resolveEmulatorEndpoint()` qui lit `process.env.FIRESTORE_EMULATOR_HOST` (fallback `127.0.0.1:8088`, conforme à `firebase.json` → `emulators.firestore.port = 8088`) et passe explicitement `host` et `port` à `initializeTestEnvironment()`.
2. Vérification explicite de l'existence de `firestore.rules` (`existsSync`) et journalisation diagnostique sans secret (`projectId`, `host`, `port`, `rulesBytes`).
3. Calibration des timeouts de hooks : `beforeAll(..., 45_000)` pour absorber la compilation JVM à froid de `firestore.rules` (132,8 Ko, ~19,7 s mesurés) et `afterAll(..., 20_000)`.
4. Complétion de la fixture de seed `users/uid_emp1` (`employeeId: "emp1"`) et `users/uid_emp2` (`employeeId: "emp2"`) pour refléter le contrat d'identité utilisateur attendu par `getActorEmployeeId()` dans `firestore.rules`.

**Garanties respectées :**
- Aucune modification de `firestore.rules`.
- Aucune modification de `firestore.indexes.json`.
- Aucune modification des services métier.
- Aucune assertion sécurité affaiblie, contournée ou convertie en `skip`/mock.

---

## 4. Configuration effective de l'émulateur

| Paramètre | Valeur vérifiée |
|---|---|
| Runtime Java | OpenJDK `21.0.13.1` LTS (`C:\Users\yjanvier\AppData\Local\Programs\jdk-21`) |
| Firebase CLI | `15.38.1` |
| Project ID isolé | `finops-gate12-rules-test` |
| Endpoint Firestore Emulator | `127.0.0.1:8088` (déclaré dans `firebase.json`) |
| Fichier Rules chargé | `firestore.rules` (`132 845` octets) |
| Vitest | `4.1.11` |

---

## 5. Preuves d'exécution — Certification Firestore Emulator (Phase 3)

### Commande exécutée

```powershell
$env:JAVA_HOME = 'C:\Users\yjanvier\AppData\Local\Programs\jdk-21'
$env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
npx firebase-tools emulators:exec --only firestore --project finops-gate12-rules-test "npx vitest run src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts"
```

### Résultat détaillé

- **Exit code :** `0` (`EMULATOR_CERT_EXIT=0`)
- **Durée totale Vitest :** `25.57s` (`tests 24.76s`)
- **Test Files :** `1 passed (1)`
- **Tests :** **`2 passed (2)`** (`0 skipped`, `0 failed`)

### Preuves d'évaluation dynamique réelle des règles

Les logs gRPC de l'émulateur confirment que chaque tentative d'écriture directe client a été évaluée et rejetée dynamiquement par `firestore.rules` :

1. **Test 1 — `allows EMPLOYEE to read own attendance & badge, denies colleague attendance/badge, and denies all direct writes` (`PASS`, `2333ms`) :**
   - Lecture de sa propre présence (`attendance_records/att_emp1`) : **AUTORISÉE** (`assertSucceeds`).
   - Requête `list` sur ses propres présences (`where business_id == biz_a && employeeId == emp1`) : **AUTORISÉE** (`assertSucceeds`).
   - Lecture de son propre badge actif (`employee_badges/badge_emp1`) : **AUTORISÉE** (`assertSucceeds`).
   - Lecture de la présence d'un collègue (`attendance_records/att_emp2`) : **REFUSÉE** (`assertFails`).
   - Lecture du badge d'un collègue (`employee_badges/badge_emp2`) : **REFUSÉE** (`assertFails`).
   - Lecture cross-tenant (`attendance_records/att_other_biz`) : **REFUSÉE** (`assertFails`).
   - Écriture directe `create`/`update` client sur `attendance_records` : **REFUSÉE** (`7 PERMISSION_DENIED: false for 'create' @ L790, false for 'create' @ L2695, false for 'update' @ L790, false for 'update' @ L2695`).
   - Mise à jour directe `update` client sur `attendance_records/att_emp1` : **REFUSÉE** (`7 PERMISSION_DENIED: false for 'update' @ L1806, false for 'update' @ L2695`).
   - Suppression directe `delete` client sur `employee_badges/badge_emp1` : **REFUSÉE** (`7 PERMISSION_DENIED: false for 'delete' @ L1769, false for 'delete' @ L2695`).
2. **Test 2 — `denies unverified email matching on self records` (`PASS`) :**
   - Matching par email avec `email_verified: false` sur `attendance_records/att_emp1` : **REFUSÉ** (`assertFails`).

---

## 6. Vérifications de non-régression (Phase 4)

| Vérification | Commande | Résultat | Détails |
|---|---|---|---|
| Suites sécurité connexes | `npx vitest run src/tests/unit/security/Gate12AttendanceSecurityAndAntiSpoofing.test.ts src/tests/unit/security/P025FirestoreFinancialRules.test.ts` | **PASS** (`0`) | 2 fichiers, **14/14 tests PASS** (`1.94s`) |
| TypeScript | `npx tsc --noEmit` | **PASS** (`0`) | 0 erreur |
| Build Production | `npm run build` | **PASS** (`0`) | Vite (`39.79s`) + `dist/server.cjs` (`1.6mb`) + `api/_server.cjs` (`1.6mb`) |
| Diff Git | `git diff --name-status` / `git diff --cached --name-only` | **CONFORME** | 1 seul fichier modifié (`M src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts`), 0 fichier stagé |

---

## 7. Verdict final

**`GATE 13A.1 PASS`**

La certification dynamique des Firestore Security Rules de Gate 12 sur émulateur réel est validée à 100 % (2/2 tests exécutés et réussis sans aucun `skip`, 14/14 tests sécurité connexes PASS, `tsc --noEmit` PASS, `npm run build` PASS). Aucun déploiement, commit ou push n'a été effectué conformément aux restrictions de la Gate.
