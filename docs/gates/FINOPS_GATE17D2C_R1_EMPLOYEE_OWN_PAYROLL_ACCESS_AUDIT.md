# FINOPS ERP — GATE 17D.2C-R1 : AUDIT READ-ONLY — ACCÈS `EMPLOYEE` À SA PROPRE PAIE

**Date :** 2026-12-16  
**Mode :** STRICT READ-ONLY (aucun code, aucune règle, aucune configuration et aucune donnée modifiés)  
**Commit de référence :** `51ea3fef1a83e678db025d73fcb60ebd5868151c` (`main`)

---

## 1. Verdict et niveau de gravité

- **Verdict :** **`CONFIRMED DEFECT — DOUBLE ROOT CAUSE (FRONTEND GATEKEEPER + UNFILTERED FALLBACK QUERY)`**
- **Niveau de gravité :**
  - **P1 (Fonctionnel / RBAC applicatif) :** un utilisateur `EMPLOYEE` ne peut pas consulter ses propres fiches de paie dans `Employee Workspace → Ma Paie` en Production.
  - **P0 (Fuite de données) :** **AUCUNE** — les règles Firestore (`firestore.rules:1929–1943`) empêchent effectivement un `EMPLOYEE` d'accéder aux fiches d'un autre employé ou d'une autre entreprise.
  - **P2 (Durcissement sécurité détecté) :** `firestore.rules:339` utilise un fallback permissif `request.auth.token.get('email_verified', true) == true` (devrait être `false` par défaut) et l'accès `allow list` auto-scopé dépend de la présence effective de `employeeId` dans le token ou dans `users/{uid}`.

---

## 2. Fichiers et lignes concernés

| Fichier | Lignes | Rôle dans l'anomalie |
|---|---|---|
| `src/contexts/BusinessContext.tsx` | `284` | Appelle `usePayrollRecords(activeBusinessId)` pour tous les rôles (y compris `EMPLOYEE`). |
| `src/hooks/useRepositories.ts` | `64–82`, `233–275` | Construit correctement le filtre client `business_id == bizId` + `employeeId == selfEmpId` pour les non-RH, puis appelle `useRealtimeSubscription("payroll_records", filters, ...)`. |
| `src/hooks/useRealtimeSubscription.ts` | `227–238` | Construit `subKey = "payroll_records:<bizId>:business_id_==_...;employeeId_==_..."` et appelle `realtimeManager.subscribe(subKey, finalQuery, ...)`. |
| `src/services/firestore/realtimeManager.ts` | `66–78` | Extrait uniquement `collectionPath = keyParts[0]` (`"payroll_records"`), ignore les filtres de la clé, appelle `SubscriptionAccessControl.evaluateSubscription("payroll_records", requestedBizId)` et bloque le flux avant Firestore. |
| `src/services/security/SubscriptionAccessControl.ts` | `15`, `95–124` | Associe inconditionnellement `payroll_records` à `capability: "payroll.view"` et `allowedRoles` sans `EMPLOYEE` ; journalise `Missing capability "payroll.view"` et rejette. Ne contient pas d'entrée pour `emp_payroll_records`. |
| `src/services/PermissionService.ts` | `98`, `415–445`, `774`, `977–980` | `payroll.view` n'est pas accordée à `EMPLOYEE` (et `modules.payroll = false` à L423). Aucune capacité `payroll.view_own` n'existe. |
| `src/pages/employee/components/MyPayrollSection.tsx` | `62–91` | Ouvre une **seconde** souscription directe `emp_payroll_records:${bizId}:${employee.id}` avec `tenantQuery(collection(db, "payroll_records"), bizId, limit(300))` **sans `where("employeeId", "==", ...)`** côté Firestore (filtrage uniquement en JS aux lignes 73–85). |
| `src/services/firestore/subscriptionRegistry.ts` | `155–162` | Remonte l'erreur native Firestore `Missing or insufficient permissions` sur `emp_payroll_records:...` vers `MyPayrollSection` (`L88`). |
| `firestore.rules` | `289–303`, `327–356`, `1929–1967` | Autorise `get`/`list` sur `payroll_records` si `isTenantPayrollOrHrReader` ou `isSelfEmployeeRecord(resource.data)` (vérifié côté serveur via `request.auth.uid`, `getActorEmployeeId()`, ou email). Rejette toute requête `list` non prouvablement bornée à l'employé. |

---

## 3. Cause racine démontrée (Phase 1)

Les traces Production résultent de **deux flux distincts qui échouent chacun pour une raison différente** :

### Flux A — Souscription principale (`BusinessContext` → `usePayrollRecords`) : bloquée côté frontend
1. `usePayrollRecords` (`src/hooks/useRepositories.ts:233–255`) construit une requête contenant bien `business_id == business_id` et `employeeId == selfEmpId`.
2. `useRealtimeSubscription` passe la clé `payroll_records:<bizId>:...` à `realtimeManager.subscribe()`.
3. `realtimeManager.ts:67` ne regarde que le premier segment (`"payroll_records"`) et interroge `SubscriptionAccessControl.evaluateSubscription("payroll_records", bizId)`.
4. `SubscriptionAccessControl.ts:15, 98–123` vérifie `PermissionService.can("payroll.view")`, `allowedRoles.includes("EMPLOYEE")` et `hasRoleModuleAccess("EMPLOYEE", "payroll")` — tous trois retournent `false`.
5. **Conséquence :** `realtimeManager` bloque la souscription **avant tout appel réseau Firestore** avec `Missing capability "payroll.view"` et remonte l'erreur à `useRealtimeSubscription`.

### Flux B — Souscription de secours (`MyPayrollSection.tsx:67–89`) : rejetée par Firestore Rules
1. `MyPayrollSection.tsx:68–69` utilise la clé `emp_payroll_records:${bizId}:${employee.id}`.
2. `realtimeManager.ts:67` extrait `collectionPath = "emp_payroll_records"`, qui **n'existe pas** dans `COLLECTION_PERMISSIONS` (`SubscriptionAccessControl.ts:13–34`). Le gatekeeper frontend retourne donc `{ allowed: true }` et laisse passer la requête vers `FirestoreSubscriptionRegistry` → Firestore natif.
3. **MAIS** `MyPayrollSection.tsx:67` exécute `tenantQuery(collection(db, "payroll_records"), bizId, limit(300))` **sans aucun filtre `where("employeeId", "==", ...)`** dans la requête Firestore ; le filtrage employé est fait uniquement en JavaScript (`L73–85`).
4. Comme **les règles Firestore ne sont pas des filtres**, Firestore évalue `allow list` (`firestore.rules:1937–1943`) : un `EMPLOYEE` n'étant pas `isTenantPayrollOrHrReader`, Firestore exige que la requête prouve que chaque document potentiellement retourné satisfait `isSelfEmployeeRecord(resource.data)`. Sans filtre `employeeId == <actorEmployeeId>` dans la requête, Firestore rejette immédiatement le stream avec `Missing or insufficient permissions`, remonté par `FirestoreSubscriptionRegistry` (`subscriptionRegistry.ts:155`) vers `MyPayrollSection` (`L88`).

### Réponses directes aux questions de Phase 1
- **Qui demande `payroll.view` ?** `SubscriptionAccessControl.ts:15` (pour toute clé commençant par `payroll_records`).
- **À quel endroit le contrôle est-il effectué ?** Dans `realtimeManager.ts:71` → `SubscriptionAccessControl.evaluateSubscription()` (`L95–124`), avant `subscriptionRegistry.subscribe()`.
- **Existe-t-il déjà une capacité dédiée à la consultation de sa propre paie ?** **Non** (`0` occurrence de `payroll.view_own` / `view_own_payroll` / `own_payroll` dans `src/`).
- **Le filtre `employeeId` est-il imposé par une source fiable ou seulement ajouté par le client ?** Côté frontend (`useRepositories.ts:236, 241`), il est ajouté par le client à partir d'`IdentityContext`. Côté serveur (`firestore.rules:327–356, 1929–1943`), Firestore impose indépendamment `isSelfEmployeeRecord(resource.data)` à partir d'une source de confiance (`request.auth.uid`, `request.auth.token.employeeId`, `users/{uid}.employeeId`, ou email du token).
- **Comment l'identité Firebase est-elle reliée au document employé ?** Dans `firestore.rules:327–332`, `getActorEmployeeId()` lit `request.auth.token.employeeId` (ou `employee_id`), sinon `users/{request.auth.uid}.employeeId` (ou `employee_id`). **Point de vigilance :** si ni le custom claim ni `users/{uid}` ne porte `employeeId` (liaison stockée uniquement sur `employees/{empId}.firebase_uid`), `getActorEmployeeId()` retourne `''` et une requête `where("employeeId", "==", employee.id)` échouera même si le frontend est corrigé (sauf si `payroll_records` contient aussi `firebase_uid == request.auth.uid`).
- **Les règles Firestore vérifient-elles cette correspondance ?** **Oui**, sur `allow get` (`L1930–1936`) et `allow list` (`L1937–1943`) via `isTenantScoped(getBusinessId(resource.data)) && isSelfEmployeeRecord(resource.data)`.

---

## 4. Distinction entre contrôle frontend et règles Firestore

| Couche | Fichier | Comportement actuel pour `EMPLOYEE` | Peut-elle être contournée par un client modifié ? |
|---|---|---|---|
| **Frontend Gatekeeper** | `SubscriptionAccessControl.ts:15` + `realtimeManager.ts:71` | Bloque `payroll_records:*` (`Missing capability "payroll.view"`), mais laisse passer `emp_payroll_records:*` (clé non référencée). | **Oui** (client-side uniquement ; le préfixe `emp_payroll_records` le contourne déjà). |
| **Requête Client** | `useRepositories.ts:241` vs `MyPayrollSection.tsx:67` | `usePayrollRecords` filtre par `employeeId` ; `MyPayrollSection` ne filtre **pas** côté Firestore. | **Oui** (un utilisateur malveillant peut altérer les filtres ou appeler le SDK directement). |
| **Firestore Security Rules** | `firestore.rules:327–356, 1929–1943` | **Autorité réelle :** exige `isTenantScoped(bizId)` ET (`isTenantPayrollOrHrReader(bizId)` OU `isSelfEmployeeRecord(resource.data)`). | **Non** (évalué côté serveur Firebase indépendamment du client). |

---

## 5. Matrice RBAC actuelle (`payroll_records`)

| Rôle | `PermissionService.can("payroll.view")` | `SubscriptionAccessControl` (`payroll_records`) | `firestore.rules` (`payroll_records` read) | `firestore.rules` (`payroll_records` write) |
|---|---|---|---|---|
| `SUPER_ADMIN` | Autorisé | Autorisé | Autorisé (global) | Autorisé |
| `OWNER` / `OWNER_ADMIN` / `ADMIN` | Autorisé | Autorisé (`OWNER_ADMIN` via `can`/`module`) | Autorisé (tenant-scoped) | Autorisé (non scellé) |
| `MANAGER` | Autorisé | Autorisé | Autorisé (tenant-scoped) | Autorisé (non scellé) |
| `ACCOUNTANT` | Autorisé | Autorisé | Autorisé (tenant-scoped) | Selon `canValidateOrSealPayroll` |
| `HR_PAYROLL` / `AUDITOR` | Variable (hors `allowedRoles` L15 !) | Dépend de `can("payroll.view")` / `module` | Autorisé (`isTenantPayrollOrHrReader`) | `AUDITOR` refusé |
| `EMPLOYEE` | **Refusé** | **Bloqué** (`Missing capability "payroll.view"`) | **Auto-scopé uniquement** (`isSelfEmployeeRecord`) | **Refusé** |
| `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER` | **Refusé** | **Bloqué** | **Auto-scopé uniquement** (`isSelfEmployeeRecord`) | **Refusé** |

---

## 6. Risques d'accès indu et vérification de l'isolation (Phase 2)

1. **Un `EMPLOYEE` modifiant `employeeId` côté client pour lire la paie d'un collègue :** **BLOQUÉ par Firestore** (`firestore.rules:1934, 1941`). `isSelfEmployeeRecord(resource.data)` compare le document exclusivement à `request.auth.uid`, `getActorEmployeeId()` (token ou `users/{uid}`), et l'email du token — jamais au paramètre de filtre fourni par le client.
2. **Un `EMPLOYEE` modifiant `business_id` pour lire une autre entreprise :** **BLOQUÉ par Firestore** (`isTenantScoped(getBusinessId(resource.data))` aux lignes `1932` et `1939`).
3. **Un `EMPLOYEE` contournant `realtimeManager` par appel direct au SDK Firestore :** **BLOQUÉ par Firestore** sur tout document ne lui appartenant pas. En revanche, le contournement de `realtimeManager` sur sa propre clé (`emp_payroll_records:`) montre qu'une règle `COLLECTION_PERMISSIONS` basée uniquement sur le préfixe de clé est fragile et ne doit jamais être considérée comme une barrière de sécurité autonome.
4. **Point de durcissement identifié (`firestore.rules:339`) :**
   ```
   let isEmailVerified = request.auth.token.get('email_verified', true) == true;
   ```
   La valeur par défaut `true` est permissive si le claim `email_verified` est absent du jeton. Elle doit être durcie en `false` (`request.auth.token.get('email_verified', false) == true`).

---

## 7. Architecture de correction recommandée (Phase 3)

**Ne PAS ajouter `EMPLOYEE` à `payroll.view`.** Appliquer une séparation stricte entre consultation globale (`payroll.view`) et consultation personnelle (`payroll.view_own`) :

1. **Nouvelle capacité dédiée `payroll.view_own` (`PermissionService.ts`) :**
   - Ajouter `"payroll.view_own"` au registre des capacités.
   - Autoriser `"payroll.view_own"` uniquement pour la consultation de ses propres fiches (acteurs authentifiés ayant un profil employé lié — sans jamais accorder `payroll.view`, ni `payroll.calculate`, ni `payroll.approve`, ni `payroll.lock`).
   - **Caissiers et autres profils opérationnels (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`) :** ne reçoivent **aucune** permission globale de paie supplémentaire (`payroll.view` reste `false`).
2. **Contrôle d'accès de souscription conscient du scope (`SubscriptionAccessControl.ts` + `realtimeManager.ts`) :**
   - Distinguer explicitement une souscription **globale** `payroll_records` (exigeant `payroll.view`) d'une souscription **auto-scopée** (ex. option explicite `{ selfScoped: true, expectedEmployeeId }` ou canal dédié `payroll_records_own` vérifiant `payroll.view_own` et refusant toute requête sans contrainte `employeeId` égale à l'identité authentifiée).
   - Interdire le contournement involontaire par préfixe non déclaré (référencer ou supprimer `emp_payroll_records`).
3. **Suppression / alignement de la requête non filtrée dans `MyPayrollSection.tsx:62–91` :**
   - **Recommandation principale :** supprimer la souscription redondante `emp_payroll_records` de `MyPayrollSection.tsx` et consommer exclusivement les données auto-scopées déjà fournies par `BusinessContext` (`usePayrollRecords`), afin d'éliminer le doublon de listener et la requête globale `limit(300)` systématiquement rejetée par Firestore.
   - Si un fallback reste nécessaire hors `BusinessProvider`, il **doit** inclure `where("employeeId", "==", selfEmpId)` (ou `where("firebase_uid", "==", auth.currentUser.uid)`) côté Firestore et passer par le contrôle `payroll.view_own`.
4. **Fiabilisation de la liaison identité ↔ employé et durcissement `firestore.rules` :**
   - Vérifier que chaque `payroll_records` créé/scellé comporte de façon cohérente `employeeId` (et idéalement `firebase_uid` lorsque l'employé est lié) et que `users/{uid}.employeeId` est synchronisé lors de la liaison du compte employé, afin que `getActorEmployeeId()` soit toujours résolu côté serveur.
   - Durcir `firestore.rules:339` : remplacer `request.auth.token.get('email_verified', true)` par `request.auth.token.get('email_verified', false)`.
   - **Aucun impact** sur le calcul, le scellement, l'approbation ou la réversion de paie (`create`/`update`/`delete` sur `payroll_records` inchangés).

---

## 8. Matrice des tests Firestore Emulator à ajouter (Phase 4)

| # | Scénario | Acteur / Contexte | Opération Firestore | Résultat attendu |
|---|---|---|---|---|
| **1** | `EMPLOYEE` lisant sa propre fiche | `EMPLOYEE` tenant A, `users/{uid}.employeeId == "emp_1"` | `getDoc(payroll_records/rec_emp1)` + `getDocs(where(business_id==A), where(employeeId=="emp_1"))` | **AUTORISÉ (`assertSucceeds`)** |
| **2** | `EMPLOYEE` lisant la fiche d'un autre employé | `EMPLOYEE` tenant A (`emp_1`) | `getDoc(payroll_records/rec_emp2)` + `getDocs(where(business_id==A), where(employeeId=="emp_2"))` | **REFUSÉ (`assertFails`)** |
| **3** | `EMPLOYEE` lisant une fiche d'une autre entreprise | `EMPLOYEE` tenant A (`emp_1`) | `getDoc(payroll_records/rec_bizB_emp1)` + `getDocs(where(business_id==B), where(employeeId=="emp_1"))` | **REFUSÉ (`assertFails`)** |
| **4** | `EMPLOYEE` sans identité employé liée | `EMPLOYEE` tenant A, sans `employeeId` dans token ni `users/{uid}` | `getDocs(where(business_id==A), where(employeeId=="emp_1"))` + `getDoc(rec_emp1)` | **REFUSÉ (`assertFails`)** |
| **5** | `OWNER` consultant la paie de son entreprise | `OWNER` tenant A | `getDocs(where(business_id==A))` sur `payroll_records` (multi-employés) | **AUTORISÉ (`assertSucceeds`)** (refusé sur tenant B) |
| **6** | Rôle non autorisé (ex. `JUNIOR_TELLER` sur fiche d'un autre employé, ou `EMPLOYEE` sans filtre) | `JUNIOR_TELLER` tenant A (`emp_teller`) | `getDocs(where(business_id==A))` (sans filtre employé) et `getDoc(rec_emp1)` | **REFUSÉ (`assertFails`)** |
| **7** | Requête directe Firestore contournant le filtre client | `EMPLOYEE` tenant A appelant directement `getDocs(where(business_id==A), limit(300))` (comme `MyPayrollSection.tsx:67`) | Requête `list` sans filtre `employeeId` ou avec `employeeId` falsifié | **REFUSÉ (`assertFails`)** |

---

## 9. Fichiers qui seraient concernés par une future correction

- `src/services/PermissionService.ts` (ajout capacité `payroll.view_own` sans toucher `payroll.view`).
- `src/services/security/SubscriptionAccessControl.ts` (support du scope `payroll.view_own` pour souscription auto-scopée).
- `src/services/firestore/realtimeManager.ts` (transmission explicite du scope auto-scopé si nécessaire).
- `src/hooks/useRepositories.ts` (`usePayrollRecords` utilisant le canal/scope auto-scopé pour non-RH).
- `src/pages/employee/components/MyPayrollSection.tsx` (suppression de la souscription non filtrée `emp_payroll_records` redondante ou ajout du filtre serveur `employeeId`).
- `firestore.rules` (durcissement ligne 339 : `email_verified` par défaut `false`).
- Nouveau fichier de tests Emulator (ex. `src/tests/unit/security/Gate17D2CR1EmployeeOwnPayrollEmulator.test.ts`) + test unitaire `SubscriptionAccessControl` / `PermissionService`.

---

## 10. Confirmation explicite READ-ONLY

- **Aucun code source modifié.**
- **Aucune règle Firestore (`firestore.rules`) ni index (`firestore.indexes.json`) modifié.**
- **Aucune donnée Production consultée ni modifiée.**
- **Aucune configuration, aucun secret, aucun commit, aucun push et aucun déploiement exécuté.**
- Seul le présent rapport Markdown a été créé. Arrêt en attente d'une autorisation distincte avant toute correction.
