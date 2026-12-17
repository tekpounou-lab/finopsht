# FINOPS ERP — GATE 18B-R3 : MICRO-REMÉDIATION NOTIFICATIONS (LOCAL-ONLY)

**Date :** 17 décembre 2026  
**Mode :** `LOCAL-ONLY — STRICT SCOPE — NO COMMIT — NO PUSH — NO DEPLOYMENT`  
**Repository :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**Baseline Git :** `259f4df1b3e03bd56193ae4fb7d731d1074838f4` (`HEAD == origin/main`)  
**Références :** `FINOPS_GATE18B_R2_INDEPENDENT_RECONCILIATION_REPORT.md`, `FINOPS_GATE18B_NOTIFICATIONS_REMEDIATION_REPORT.md`

---

## VERDICT FINAL : `PASS`

Toutes les anomalies ciblées par Gate 18B-R3 (`G18BR2-P1-01` et `G18BR2-P2-01`) sont corrigées et prouvées sur Firestore Emulator réel (OpenJDK 21), sans régression TypeScript, build, unitaire ni RBAC. Aucun staging, commit, push ni déploiement n'a été effectué.

---

## 1. IDENTITÉ GIT ET BASELINE

| Contrôle | Valeur vérifiée |
|---|---|
| Dépôt | `C:\Users\yjanvier\Documents\finopsht\finopsht` |
| Branche | `main` |
| `HEAD` local | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` |
| `origin/main` | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` |
| Index staged (`git diff --cached --name-only`) | Vide (0 fichier) |
| `git diff --check` | Exit `0` |
| Périmètre total Gate 18B + R3 | Exactement **13 fichiers** (11 suivis modifiés `+634/-283` + 2 nouveaux fichiers de tests) |

---

## 2. FICHIERS MODIFIÉS PENDANT GATE 18B-R3 ET JUSTIFICATION

Seuls **4 fichiers déjà dans le périmètre des 13 fichiers Gate 18B** ont été mis à jour pendant R3 (0 fichier hors périmètre touché) :

1. **`firestore.rules`** :
   - Ajout de `hasConsistentNotificationTargets(data)` et durcissement de `isValidNotificationCreate(data)` pour exiger la présence et l'égalité stricte `targetUserId == target_user_id`, la cohérence `targetRoles` / `target_roles`, et interdire `isBroadcast == true` dès qu'un `targetUserId` / `target_user_id` est renseigné.
   - Remplacement des accès `.get('target_user_id', '') == ''` dans `isNotificationBroadcastDoc(data)` et `isRoleTarget` par des accès directs `data.targetUserId == '' && data.target_user_id == ''` (garantissant la non-contournabilité sur `allow list` et l'exclusion fail-closed de tout document historique contradictoire).
   - Ajout de `isValidUserPreferencesPayload(data)` sur `match /user_preferences/{userId}` (`allow create`, `allow update`) imposant côté serveur `readNotificationIds is list && readNotificationIds.size() <= 500` lorsque le champ est présent.
2. **`src/hooks/useNotifications.ts`** :
   - Ajout du filtre explicite `{ field: "target_user_id", operator: "==", value: "" }` dans `roleFilters` (Requête 2) et `broadcastFilters` (Requête 3) afin que les deux requêtes soient 100 % prouvables statiquement par Firestore `allow list` sans relâcher la garde `target_user_id`.
3. **`firestore.indexes.json`** :
   - Mise à jour des deux index composites locaux (non encore déployés) des flux Rôle (`L324-334`) et Broadcast (`L335-345`) pour inclure `{ "fieldPath": "target_user_id", "order": "ASCENDING" }` en exact alignement avec `useNotifications.ts`.
4. **`src/tests/unit/security/Gate18BNotificationsEmulator.test.ts`** :
   - Ajout des tests 5, 6 et 7 couvrant réellement `getDocs()` sur les 3 flux (`personalFilters`, `roleFilters`, `broadcastFilters` avec `orderBy("createdAt", "desc")`), les créations/lectures de documents contradictoires/historiques snake_case, et le plafond serveur `<= 500` sur `user_preferences/{userId}`.

---

## 3. ANALYSE DE COMPATIBILITÉ STATIQUE DES TROIS REQUÊTES (`G18BR2-P1-01`)

### Constat critique prouvé pendant R3
Lors de la première exécution Emulator R3 avec `.get('target_user_id', '') == ''` dans `firestore.rules`, le test #6 a démontré un risque subtil : lorsque `target_user_id` n'était pas contraint dans la requête `getDocs()`, la valeur par défaut `''` de `.get(...)` permettait à une requête broadcast d'aboutir malgré la présence d'un document malformé `{ targetUserId: "", target_user_id: "uid_emp_2", isBroadcast: true }`.

### Solution retenue (prouvée sur Emulator)
En utilisant l'accès direct `data.targetUserId == '' && data.target_user_id == ''` dans `firestore.rules` **et** en filtrant `targetUserId == ""` + `target_user_id == ""` dans les Requêtes 2 et 3 de `useNotifications.ts` :

| Flux `useNotifications.ts` | Contraintes de la requête | Preuve statique `firestore.rules` (`allow list`) | Index `firestore.indexes.json` |
|---|---|---|---|
| **1. `personalFilters`** | `businessId == biz`, `targetUserId == uid`, `orderBy("createdAt", "desc")` | `isPersonalTarget` satisfait (`targetUserId == request.auth.uid`) | `businessId ASC, targetUserId ASC, createdAt DESC` |
| **2. `roleFilters`** | `businessId == biz`, `targetUserId == ""`, `target_user_id == ""`, `targetRoles array-contains role`, `orderBy("createdAt", "desc")` | `isRoleTarget` prouvé statiquement (`targetUserId == '' && target_user_id == '' && roleUpper in targetRoles`) | `businessId ASC, targetUserId ASC, target_user_id ASC, targetRoles CONTAINS, createdAt DESC` |
| **3. `broadcastFilters`** | `businessId == biz`, `targetUserId == ""`, `target_user_id == ""`, `isBroadcast == true`, `orderBy("createdAt", "desc")` | `isNotificationBroadcastDoc` prouvé statiquement (`isBroadcast == true && targetUserId == '' && target_user_id == ''`) | `businessId ASC, targetUserId ASC, target_user_id ASC, isBroadcast ASC, createdAt DESC` |

- Toute requête omettant `target_user_id == ""` sur les flux rôle/broadcast est **rejetée par Firestore (`PERMISSION_DENIED`)**.
- Les jeux de résultats vides (ex. `EMPLOYEE` sur `roleFilters`, `AUDITOR`/`MANAGER`/`OWNER` sur `personalFilters`) **réussissent** proprement (`[]`).

---

## 4. TRAITEMENT DES DOCUMENTS HISTORIQUES ET ALIAS `snake_case`

### Audit des producteurs du dépôt
- **Unique producteur applicatif :** `src/repositories/NotificationRepository.ts:401-437` (`NotificationRepository.create()`), qui écrit systématiquement `targetUserId === target_user_id` et `targetRoles === target_roles`.
- `src/scripts/cleanupObsoleteFields.ts:20,41` identifie `target_user_id` et `target_roles` comme champs historiques obsolètes sur `notifications`.

### Comportement sur documents historiques / malformés
- **Documents contradictoires** (ex. `targetUserId: ""` + `target_user_id: "uid_emp_2"` + `isBroadcast: true` / `targetRoles: ["EMPLOYEE"]`) :
  - **Création :** bloquée côté serveur par `hasConsistentNotificationTargets(data)` (même pour `OWNER`).
  - **Lecture (`getDoc`) :** refusée (`PERMISSION_DENIED`) pour tout acteur autre que `uid_emp_2` / `SUPER_ADMIN`.
  - **Lecture (`getDocs`) :** jamais retournés par `roleFilters` ni `broadcastFilters` (exclus par `where("target_user_id", "==", "")` et bloqués par les règles).
- **Migration optionnelle (hors périmètre R3, non exécutée) :** si d'anciens documents broadcast/rôle en Production n'avaient jamais reçu le champ `target_user_id: ""` (absent), ils resteront fail-closed (invisibles, zéro fuite) jusqu'à un backfill dédié (`target_user_id: doc.targetUserId ?? ""`) si jugé utile.

---

## 5. RÉSULTATS DÉTAILLÉS DES TESTS EMULATOR (RELANCÉS PENDANT R3)

**Commande exécutée (OpenJDK 21 : `C:\Users\yjanvier\AppData\Local\Programs\jdk-21`) :**
```powershell
$env:JAVA_HOME = "C:\Users\yjanvier\AppData\Local\Programs\jdk-21"; $env:PATH = "$env:JAVA_HOME\bin;$env:PATH"; npx firebase emulators:exec --only firestore "npx vitest run src/tests/unit/security/Gate18BNotificationsEmulator.test.ts src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts"
```
**Code de sortie :** `0` — **9/9 PASS (2/2 fichiers)**

| Suite / Test | Résultat |
|---|---|
| `Gate12FirestoreRulesEmulator.test.ts` — 1. EMPLOYEE own attendance/badge + denies colleague & writes | **PASS** |
| `Gate12FirestoreRulesEmulator.test.ts` — 2. Denies unverified email matching on self records | **PASS** |
| `Gate18BNotificationsEmulator.test.ts` — 1. READ matrix (`getDoc` + isolation) | **PASS** |
| `Gate18BNotificationsEmulator.test.ts` — 2. CREATE matrix (EMPLOYEE, AUDITOR, 4 Tellers, forged, untargeted, cross-tenant DENIED; OWNER/MANAGER ALLOWED) | **PASS** |
| `Gate18BNotificationsEmulator.test.ts` — 3. UPDATE & PER-USER PREFERENCES matrix | **PASS** |
| `Gate18BNotificationsEmulator.test.ts` — 4. DELETE matrix | **PASS** |
| `Gate18BNotificationsEmulator.test.ts` — 5. **LIST QUERIES (`G18BR2-P1-01`)** : `getDocs()` réel sur `personalFilters`, `roleFilters`, `broadcastFilters` + `orderBy("createdAt", "desc")` pour `EMPLOYEE`, `AUDITOR`, `MANAGER`, `OWNER` + rejets cross-user/cross-role/cross-tenant | **PASS** |
| `Gate18BNotificationsEmulator.test.ts` — 6. **CONTRADICTORY & HISTORICAL SNAKE_CASE (`G18BR2-P1-01`)** : créations contradictoires refusées, lecture `getDoc` refusée, bypass sans `target_user_id` refusé, `getDocs` sûr ne fuit jamais `legacy_malformed_priv` | **PASS** |
| `Gate18BNotificationsEmulator.test.ts` — 7. **USER PREFERENCES SERVER CAP (`G18BR2-P2-01`)** : absent autorisé, 500 autorisé, 501 refusé, non-list (`string`, `object`, `number`) refusé, écriture cross-user refusée | **PASS** |

---

## 6. VALIDATION DU PLAFOND SERVEUR `readNotificationIds` (`G18BR2-P2-01`)

Règle ajoutée dans `firestore.rules:893-907` :
```cel
function isValidUserPreferencesPayload(data) {
  return !('readNotificationIds' in data) || (
    data.readNotificationIds is list &&
    data.readNotificationIds.size() <= 500
  );
}
```
- Champ absent (`{ theme: "dark", locale: "fr" }`) : **AUTORISÉ** (Test #7 PASS).
- Liste de 500 éléments : **AUTORISÉ** (Test #7 PASS).
- Liste de 501 éléments : **REFUSÉ (`PERMISSION_DENIED`)** (Test #7 PASS).
- Valeurs non-list (`"not_a_list"`, `{ a: true }`, `42`) : **REFUSÉES (`PERMISSION_DENIED`)** (Test #7 PASS).
- Écriture sur `user_preferences/{autre_uid}` : **REFUSÉE (`PERMISSION_DENIED`)** (Test #7 PASS).
- Restrictions `allow read` / `allow delete` (`isSuperAdmin()`) : **PRÉSERVÉES À L'IDENTIQUE**.

---

## 7. RÉSULTATS DES TESTS UNITAIRES, RBAC, TYPESCRIPT ET BUILD

### Validations réellement relancées pendant R3 (après les dernières modifications)

| Commande exacte | Code sortie | Résultat |
|---|---|---|
| `npx vitest run src/tests/unit/security/Gate18BNotificationsUnit.test.ts src/tests/NotificationRepository.test.ts src/tests/unit/security/Gate17D2FRRemediation.test.ts src/tests/unit/security/Gate17D2CR2EmployeeOwnPayroll.test.ts` | `0` | **37/37 PASS** (`7` notif unit + `9` `NotificationRepository` + `10` `Gate17D2FR` + `11` `Gate17D2CR2`) |
| `npx tsc --noEmit` | `0` | **PASS** (0 erreur TypeScript) |
| `npm run build` | `0` | **PASS** (`vite build` 47.75s + `dist/server.cjs` + `api/_server.cjs`) |
| `git diff --check` | `0` | **PASS** (0 anomalie whitespace/conflit) |

### Validations héritées de Gate 18B (non relancées en R3)
- Suites RBAC complémentaires hors fichiers listés ci-dessus (ex. `Gate17D0RCompatibility.test.ts` relancé en Gate 18B).
- Aucun test Production exécuté (interdit en mode LOCAL-ONLY).

---

## 8. RÉGRESSIONS ÉVENTUELLES

- **Aucune régression détectée** sur les modules Notifications, RBAC, Employee Space, Attendance/Badge (`Gate12FirestoreRulesEmulator.test.ts`), ni sur la compilation/build.
- `allow create` reste strictement limité à `SUPER_ADMIN` et `isTenantAdminOrManager` (aucun affaiblissement).

---

## 9. RISQUES RÉSIDUELS

1. **`G18BR2-P2-02` (hors périmètre R3 — suivi ultérieur) :** les notifications émises côté client par des rôles non-admin (`PendingBusinessRepository.ts:75`, `ApprovalEngine.ts:76`, `WorkflowEngine.ts:407`) restent absorbées par `console.warn` sans casser les workflows métier ; migration recommandée vers des endpoints serveur Admin SDK dans une Gate ultérieure.
2. **Ordre de déploiement futur (lorsque autorisé) :** les 3 nouveaux index de `firestore.indexes.json` devront être déployés et `READY` en Production **avant** le déploiement applicatif utilisant les 3 requêtes `useNotifications.ts` ; et les nouvelles `firestore.rules` devront être déployées de façon coordonnée.
3. **Concurrence multi-onglets `user_preferences/{uid}` :** `setDoc(..., { merge: true })` reste last-write-win (faible impact, uniquement sur le marquage lu/non-lu d'un même utilisateur dans deux onglets simultanés).

---

## 10. VERDICT FINAL

**`PASS`** — Les 5 critères PASS de Gate 18B-R3 sont intégralement satisfaits et vérifiés sur Firestore Emulator (OpenJDK 21), Vitest, TypeScript et Build production. Le changeset local des **13 fichiers** est prêt pour une éventuelle réconciliation finale ou autorisation explicite de staging/commit.

**STOP — Aucun staging, commit, push, déploiement ni changement Production n'a été effectué.**
