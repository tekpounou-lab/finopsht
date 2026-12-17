# FINOPS ERP — GATE 18B-R2 : INDEPENDENT NOTIFICATIONS SECURITY & CHANGESET RECONCILIATION REPORT

**Date :** 17 décembre 2026  
**Mode :** `STRICT READ-ONLY — NO MODIFICATION — NO COMMIT — NO PUSH — NO DEPLOYMENT`  
**Repository :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**Baseline Git :** `259f4df1b3e03bd56193ae4fb7d731d1074838f4` (`HEAD == origin/main`, parent `450a7eef5f5b5a141d6503b96f262a3a39351ba5`)  
**Références :** `FINOPS_GATE18A_NOTIFICATIONS_MODULE_AUDIT.md`, `FINOPS_GATE18B_NOTIFICATIONS_REMEDIATION_REPORT.md`

---

## VERDICT FINAL : `FAIL` — BLOCAGE PUBLICATION (1 ANOMALIE P1 BLOQUANTE + 2 OBSERVATIONS P2)

> **Décision :** **NE PAS STAGER, NE PAS COMMITER, NE PAS POUSSER ET NE PAS DÉPLOYER** en l'état.
>
> La réconciliation indépendante confirme que les 3 corrections de sécurité P0 (`firestore.rules:2492-2568`), les 3 index composites (`firestore.indexes.json:315-343`) et les 5 corrections UI/fonctionnelles P1 sont présents et cohérents, **MAIS elle a mis en évidence 1 défaut P1 bloquant (`G18BR2-P1-01`) non détecté par l'émulateur Gate 18B** qui ferait échouer en `PERMISSION_DENIED` les requêtes `list` des flux `roleStream` et `broadcastStream` en Production pour tous les rôles non-`SUPER_ADMIN`.

---

## 1. IDENTITÉ ET INTÉGRITÉ GIT — `PASS`

| Contrôle | Valeur vérifiée | Statut |
|---|---|---|
| Dépôt | `C:\Users\yjanvier\Documents\finopsht\finopsht` | PASS |
| Branche | `main` | PASS |
| `HEAD` local | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` | PASS |
| `origin/main` | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` (`HEAD == origin/main`) | PASS |
| Parent `HEAD~1` | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | PASS |
| Index staged (`git diff --cached --name-only`) | Vide (0 fichier) | PASS |
| `git diff --check` | Code sortie `0` (aucune erreur whitespace/conflit) | PASS |
| Fichiers modifiés / créés dans le changeset | Exactement **13 fichiers** (11 suivis modifiés `+595/-281` + 2 nouveaux tests non suivis) | PASS |
| Modifications préexistantes écrasées | Aucune | PASS |

### Inventaire exact des 13 fichiers vérifiés
- **11 fichiers suivis modifiés :**
  1. `firestore.indexes.json` (`+29`)
  2. `firestore.rules` (`+72/-...`)
  3. `src/components/DashboardShell.tsx` (`+1`)
  4. `src/components/NotificationsCenter.tsx` (`+1`)
  5. `src/components/notifications/NotificationCard.tsx` (`+15/-...`)
  6. `src/components/notifications/NotificationCenter.tsx` (`+46/-...`)
  7. `src/hooks/useNotifications.ts` (`+375/-...`)
  8. `src/hooks/useRepositories.ts` (`+6/-...`)
  9. `src/pages/employee/components/MyNotificationsSection.tsx` (`+222/-...`)
  10. `src/repositories/NotificationRepository.ts` (`+107/-...`)
  11. `src/types/notifications.ts` (`+2`)
- **2 nouveaux fichiers de tests (non suivis) :**
  12. `src/tests/unit/security/Gate18BNotificationsEmulator.test.ts`
  13. `src/tests/unit/security/Gate18BNotificationsUnit.test.ts`

*(Les rapports Markdown `FINOPS_GATE*.md` et `FINAYITI_*.md` non suivis hors périmètre restent intacts et non stagés.)*

---

## 2. RÉCONCILIATION INDÉPENDANTE DES TROIS P0 — `FAIL` (P0-01 `allow list` incompatible avec Requêtes 2 & 3)

### P0-01 — Lecture (`firestore.rules:2493-2544`) — **BLOQUANT (`G18BR2-P1-01`)**

**Règles inspectées (`firestore.rules:2493-2513`) :**
```cel
function isNotificationBroadcastDoc(data) {
  return data.get('isBroadcast', false) == true &&
    data.get('targetUserId', '') == '' &&
    data.get('target_user_id', '') == '';
}

function isNotificationTargetedToActor(data) {
  let b = getBusinessId(data);
  let roleUpper = getActorRoleLower().upper();
  let targetUid = data.get('targetUserId', '');
  let targetUidSnake = data.get('target_user_id', '');
  let hasNoUserTarget = targetUid == '' && targetUidSnake == '';
  let isPersonalTarget = targetUid == request.auth.uid || targetUidSnake == request.auth.uid;
  let isRoleTarget = hasNoUserTarget && roleUpper != '' && (
    roleUpper in data.get('targetRoles', []) ||
    roleUpper in data.get('target_roles', [])
  );
  return !(b in ['none', '', null]) &&
    isTenantScoped(b) &&
    (isPersonalTarget || isRoleTarget || isNotificationBroadcastDoc(data));
}
```

**Requêtes inspectées (`src/hooks/useNotifications.ts:112-139`) :**
1. **Requête 1 (`personalFilters`, L112-118) :** `businessId == currentBusinessId` AND `targetUserId == currentUserId` → **COMPATIBLE** avec `allow list` (Firestore prouve `targetUid == request.auth.uid`, donc `isPersonalTarget == true`).
2. **Requête 2 (`roleFilters`, L122-129) :** `businessId == currentBusinessId` AND `targetUserId == ""` AND `targetRoles array-contains currentRole` → **INCOMPATIBLE avec `allow list` !**
   - `isRoleTarget` exige `hasNoUserTarget`, qui impose **simultanément** `data.get('targetUserId', '') == '' && data.get('target_user_id', '') == ''`.
   - La Requête 2 ne filtre **pas** `target_user_id == ""`. Comme les règles Firestore ne sont pas des filtres, le moteur Firestore ne peut pas prouver statiquement que `resource.data.get('target_user_id', '') == ''` pour tous les documents correspondants → **`PERMISSION_DENIED` garanti sur `getDocs`/`onSnapshot` !**
3. **Requête 3 (`broadcastFilters`, L132-139) :** `businessId == currentBusinessId` AND `targetUserId == ""` AND `isBroadcast == true` → **INCOMPATIBLE avec `allow list` !**
   - `isNotificationBroadcastDoc(data)` exige `data.get('target_user_id', '') == ''`.
   - La Requête 3 ne filtre **pas** `target_user_id == ""` → **`PERMISSION_DENIED` garanti sur `getDocs`/`onSnapshot` !**

**Pourquoi l'émulateur Gate 18B ne l'a pas détecté :**
- Dans `src/tests/unit/security/Gate18BNotificationsEmulator.test.ts:191-210`, le test #1 n'a exécuté `getDocs(...)` que sur la Requête 1 (`personalFilters`, L194) et sur une requête non filtrée censée échouer (L201).
- Pour les notifications par rôle (`n_owner_mgr_role`, `n_auditor_role`) et broadcast (`n_broadcast_a`), le test n'a appelé que `getDoc(...)` (lecture unitaire, qui dispose du document complet en mémoire et n'applique pas la contrainte statique `list`) — **jamais `getDocs(...)` sur `roleFilters` ni `broadcastFilters`**.

**Sécurité P0-01 (`get` & isolation) :**
- Isolation inter-utilisateurs, inter-rôles, inter-tenants et rejet des documents orphelins (`isBroadcast: false`, sans cible) : **CONFIRMÉ**.
- **Correction minimale requise (hors R2) :**
  1. Dans `firestore.rules:2493-2509`, baser `hasNoUserTarget` et `isNotificationBroadcastDoc` sur le champ canonique `data.get('targetUserId', '') == ''` (qui est déjà garanti par `NotificationRepository.create()` et que l'on doit également verrouiller dans `isValidNotificationCreate` via `targetUidSnake == '' || targetUidSnake == targetUid`) afin que les Requêtes 2 et 3 soient prouvables statiquement par Firestore `allow list` sans nécessiter un 4e filtre d'égalité redondant.
  2. Ajouter dans `Gate18BNotificationsEmulator.test.ts` des assertions `assertSucceeds(getDocs(...))` reproduisant exactement les **3 requêtes** de `useNotifications.ts` (`personalFilters`, `roleFilters`, `broadcastFilters`, incluant `orderBy("createdAt", "desc")`) pour `EMPLOYEE`, `AUDITOR`, `OWNER` et `MANAGER`.

---

### P0-02 — Création (`firestore.rules:2515-2550`) — `PASS` (sécurité serveur)

- `allow create` restreint à `isSuperAdmin() || isTenantAdminOrManager(getBusinessId(request.resource.data))` avec validation stricte `isValidNotificationCreate(request.resource.data)` (`hasConsistentTenantFields`, cible obligatoire, bornes `title` `1..200`, `message` `<= 2000`, enums `type` et `severity`).
- `EMPLOYEE`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `AUDITOR` et tout accès cross-tenant sont bloqués côté serveur.
- *(Impact appelants légitimes non-admin documenté en Section 7 — `G18BR2-P2-02`.)*

---

### P0-03 — Mise à jour & Suppression (`firestore.rules:2552-2568`) — `PASS`

- `allow update` (non-`SUPER_ADMIN`) :
  - `isNonAuditorTenantMember(getBusinessId(resource.data))` → bloque `AUDITOR` et cross-tenant.
  - Exige que la cible soit `request.auth.uid` (`targetUserId` ou `target_user_id`) → bloque toute écriture sur la notification d'un autre utilisateur **et** toute mutation globale du champ `read` sur un document rôle/broadcast partagé.
  - `affectedKeys().hasOnly(['read', 'readAt', 'read_at', 'updatedAt', 'updated_at'])` + `getBusinessId(request.resource.data) == getBusinessId(resource.data)` → empêche toute mutation de `businessId`, `title`, `message`, `targetUserId`, `targetRoles`, `isBroadcast`.
- `allow delete` : restreint à `isSuperAdmin() || isTenantAdminOrManager(getBusinessId(resource.data))`.

---

## 3. AUDIT `user_preferences/{uid}` — `PASS` (avec observation `G18BR2-P2-01`)

- **Isolation (`firestore.rules:893-898`) :** `allow read, create, update` strictement borné à `request.auth.uid == userId || isSuperAdmin()`; `allow delete` réservé à `isSuperAdmin()`. Aucune lecture ni écriture croisée entre utilisateurs possible.
- **Observation `G18BR2-P2-01` (P2 — Non bloquant P0 mais recommandé) :**
  - Le plafond de 500 IDs sur `readNotificationIds` n'est appliqué que côté client (`src/repositories/NotificationRepository.ts:106`, `src/hooks/useRepositories.ts:369`), pas dans `firestore.rules:893-898`. Un client malveillant connecté sur son propre `uid` pourrait écrire un tableau arbitrairement grand dans son propre document `user_preferences/{uid}`.
  - De plus, `markAsRead` / `markAllAsRead` sur préférences utilise `setDoc(..., { merge: true })` (last-write-win en cas de double onglet simultané).
  - **Correction minimale recommandée :** ajouter dans `firestore.rules:895-896` une garde optionnelle `(!('readNotificationIds' in request.resource.data) || (request.resource.data.readNotificationIds is list && request.resource.data.readNotificationIds.size() <= 500))`.

---

## 4. VÉRIFICATION DES INDEX VS REQUÊTES — `PASS`

Les 3 nouveaux index ajoutés dans `firestore.indexes.json:315-343` correspondent exactement aux 3 flux de `src/hooks/useNotifications.ts:112-160` (`orderBy("createdAt", "desc")`) :

| Flux `useNotifications.ts` | Filtres + tri | Index `firestore.indexes.json` | Doublon |
|---|---|---|---|
| Flux 1 (`personalStream`) | `businessId ==`, `targetUserId ==`, `createdAt DESC` | L315-323 (`businessId ASC, targetUserId ASC, createdAt DESC`) | Aucun |
| Flux 2 (`roleStream`) | `businessId ==`, `targetUserId == ""`, `targetRoles array-contains`, `createdAt DESC` | L324-333 (`businessId ASC, targetUserId ASC, targetRoles CONTAINS, createdAt DESC`) | Aucun |
| Flux 3 (`broadcastStream`) | `businessId ==`, `targetUserId == ""`, `isBroadcast == true`, `createdAt DESC` | L334-343 (`businessId ASC, targetUserId ASC, isBroadcast ASC, createdAt DESC`) | Aucun |

- Aucun index historique modifié ni supprimé (64 → 67 index uniques).
- **Note déploiement :** ces 3 index devront être déployés en Production (`firebase deploy --only firestore:indexes`) **avant ou conjointement** avec le déploiement applicatif, sinon les requêtes `orderBy("createdAt", "desc")` échoueront avec `FAILED_PRECONDITION`.

---

## 5. VÉRIFICATION FONCTIONNELLE DES 5 P1 — `PASS`

| Anomalie Gate 18A | Implémentation vérifiée | Statut |
|---|---|---|
| **P1-01** (lecture globale partagée `read`) | Notifications personnelles → `updateDoc` sur `notifications/{id}`; notifications rôle/broadcast → état de lecture par utilisateur persisté dans `user_preferences/{uid}.readNotificationIds` (`NotificationRepository.ts`, `useNotifications.ts`). | PASS |
| **P1-02** (`MyNotificationsSection` déconnecté / `readIds` RAM) | `MyNotificationsSection.tsx` consommateur direct de `useNotifications()` (suppression de l'état local RAM éphémère, lecture/filtres/compteurs persistants). | PASS |
| **P1-03** (suppression UI non gardée) | Bouton suppression conditionné à `canManageNotifications` (`SUPER_ADMIN`, `OWNER`, `ADMIN`, `MANAGER`) dans `NotificationCenter.tsx` et `NotificationCard.tsx`, cohérent avec `firestore.rules:2565-2568`. | PASS |
| **P1-04** (`actionUrl` non assaini) | `sanitizeNotificationActionUrl()` bloque `javascript:`, `data:`, `vbscript:`, URLs externes absolues (`https://...`, `//...`) et n'autorise que les chemins internes `/` (vérifié dans `NotificationRepository.ts` et `NotificationCard.tsx`). | PASS |
| **P1-05** (erreurs masquées / état vide trompeur) | `useNotifications.ts`, `NotificationCenter.tsx` et `MyNotificationsSection.tsx` exposent explicitement l'état d'erreur (`error`, bannière dédiée, bouton retry) sans jamais confondre un refus de permission avec une boîte vide. | PASS |

---

## 6. RÉCONCILIATION INDÉPENDANTE DES TESTS

### Exécution indépendante relancée pendant Gate 18B-R2
- Commande : `npx vitest run src/tests/unit/security/Gate18BNotificationsUnit.test.ts src/tests/NotificationRepository.test.ts`
- Résultat : **16/16 PASS** (code sortie `0`).

### Résultats rapportés par Gate 18B (non relancés en R2)
- `51/51` tests RBAC, `18/18` tests Firestore Emulator (OpenJDK 21), `npx tsc --noEmit` (exit 0), `npm run build` (exit 0).
- **Lacune de couverture démontrée en R2 :** `Gate18BNotificationsEmulator.test.ts` ne teste **pas** `getDocs(...)` sur la Requête 2 (`roleFilters`) ni sur la Requête 3 (`broadcastFilters`), ce qui a masqué le défaut bloquant `G18BR2-P1-01`.

---

## 7. ANALYSE DE RÉGRESSION DES APPELANTS `NotificationEngine` — `G18BR2-P2-02`

Audit exhaustif de tous les appelants `NotificationEngine.*` dans le dépôt :

| Appelant | Rôle de l'acteur client | Compatible avec `allow create: isTenantAdminOrManager` ? | Comportement runtime |
|---|---|---|---|
| `src/repositories/InvitationRepository.ts:97, 150, 193` | `OWNER` / `MANAGER` / `SUPER_ADMIN` | **OUI** | Fonctionnel |
| `src/repositories/PendingBusinessRepository.ts:347, 418` | `SUPER_ADMIN` (approve/reject) | **OUI** | Fonctionnel |
| `src/repositories/PendingBusinessRepository.ts:75` | Candidat / nouvel utilisateur (`businessId: "PLATFORM_ROOT"`) | **NON** (`PERMISSION_DENIED`) | Catché par `NotificationEngine.ts:73-75` (`console.warn`), pas de crash du workflow, mais notification non créée côté client. |
| `src/services/ApprovalEngine.ts:76` | Demandeur (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `EMPLOYEE`) | **NON** (`PERMISSION_DENIED`) | Catché par `NotificationEngine.ts:73-75` (`console.warn`), workflow d'approbation intact, notification au valideur non créée côté client. |
| `src/services/ApprovalEngine.ts:161` | Valideur (`MANAGER` / `OWNER`) | **OUI** (sauf si valideur = `HEAD_TELLER`) | Fonctionnel pour `MANAGER`/`OWNER`. |
| `src/services/WorkflowEngine.ts:83, 407` | Acteur onboarding / employé | **NON** pour rôles non-admin | Catché par `NotificationEngine.ts:73-75`, notification non créée côté client. |

> **Recommandation architecture (`G18BR2-P2-02`) :** **Ne PAS affaiblir `allow create` dans `firestore.rules`** (ce qui rouvrirait `G18A-P0-02`). Les notifications générées par des workflows non-admin devront être déplacées ultérieurement vers des endpoints serveur authentifiés (Admin SDK) dans un chantier dédié.

---

## 8. RÉSUMÉ DES ANOMALIES & PROCHAINE ÉTAPE

| ID | Sévérité | Fichier(s) | Statut | Action minimale requise |
|---|---|---|---|---|
| `G18BR2-P1-01` | **P1 — BLOQUANT** | `firestore.rules:2493-2509`, `Gate18BNotificationsEmulator.test.ts` | **OUVERT** | Aligner `isNotificationBroadcastDoc` / `isNotificationTargetedToActor` (`hasNoUserTarget = targetUid == ''` + contrainte cohérence `target_user_id` en création) et prouver les 3 requêtes `getDocs` (personal, role, broadcast) sur Firestore Emulator. |
| `G18BR2-P2-01` | **P2 — Recommandé** | `firestore.rules:893-898` | **OUVERT** | Ajouter un plafond serveur `readNotificationIds.size() <= 500` sur `user_preferences/{userId}`. |
| `G18BR2-P2-02` | **P2 — Suivi ultérieur** | `ApprovalEngine.ts`, `PendingBusinessRepository.ts`, `WorkflowEngine.ts` | **DOCUMENTÉ** | Maintenir `allow create` strict côté client ; migrer l'émission de notifications de workflows non-admin vers endpoints serveur Admin SDK dans une Gate ultérieure. |

---

## PROCHAIN PROMPT OPÉRATIONNEL RECOMMANDÉ

```markdown
# FINOPS ERP — GATE 18B-R3 : MICRO-REMÉDIATION CIBLÉE `G18BR2-P1-01` & `G18BR2-P2-01` (LOCAL-ONLY)

**Mode : LOCAL-ONLY — NO COMMIT — NO PUSH — NO DEPLOYMENT**

Corriger exclusivement les deux points identifiés dans `FINOPS_GATE18B_R2_INDEPENDENT_RECONCILIATION_REPORT.md` :

1. **`G18BR2-P1-01` (P1 bloquant) :**
   - Dans `firestore.rules` (`isNotificationBroadcastDoc`, `isNotificationTargetedToActor`, `isValidNotificationCreate`), rendre `allow list` statiquement compatible avec les 3 requêtes réelles de `src/hooks/useNotifications.ts` (`personalFilters`, `roleFilters`, `broadcastFilters`) en s'appuyant sur le champ canonique `targetUserId == ''` pour `hasNoUserTarget` et en imposant la cohérence `target_user_id` à la création.
   - Dans `src/tests/unit/security/Gate18BNotificationsEmulator.test.ts`, ajouter des tests `assertSucceeds(getDocs(...))` reproduisant exactement les 3 requêtes de `useNotifications.ts` (avec `orderBy("createdAt", "desc")`) pour `EMPLOYEE`, `AUDITOR`, `MANAGER` et `OWNER`, ainsi que les rejets cross-tenant et cross-role.
2. **`G18BR2-P2-01` (P2 recommandé) :**
   - Dans `firestore.rules` (`match /user_preferences/{userId}`), ajouter la validation serveur que `readNotificationIds`, s'il est présent, est une `list` de taille `<= 500`, et ajouter un test Emulator dédié.
3. Relancer intégralement :
   - Tests Emulator Firestore (`Gate18BNotificationsEmulator.test.ts` + `Gate12FirestoreRulesEmulator.test.ts` avec OpenJDK 21),
   - Tests unitaires Notifications & RBAC,
   - `npx tsc --noEmit`, `npm run build`, `git diff --check`.
4. Produire `FINOPS_GATE18B_R3_REMEDIATION_REPORT.md` puis STOP (aucun staging, commit, push ou déploiement).
```
