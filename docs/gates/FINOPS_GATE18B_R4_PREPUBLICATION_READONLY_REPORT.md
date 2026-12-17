# FINOPS ERP — GATE 18B-R4 : PRÉFLIGHT PRÉ-PUBLICATION (STRICT READ-ONLY)

**Date :** 17 décembre 2026  
**Mode :** `STRICT READ-ONLY — NO STAGING — NO COMMIT — NO PUSH — NO DEPLOYMENT — NO PRODUCTION WRITE`  
**Repository :** `C:/Users/yjanvier/Documents/finopsht/finopsht`  
**Branche :** `main`  
**Commit local vérifié :** `3e3f1a2109bd4dc240dcd231c190bacab766dee7`  
**Baseline distante (`origin/main`) :** `259f4df1b3e03bd56193ae4fb7d731d1074838f4`

---

## VERDICT FINAL : `PASS — READY FOR EXPLICIT PUBLICATION AUTHORIZATION`

> **Condition impérative :** la publication doit respecter la séquence **zero-downtime démontrée ci-dessous (`Indexes → Frontend/Push → Rules → Tests authentifiés`)**, et **NON** l'ordre `Indexes → Rules → Frontend` qui provoquerait une coupure `PERMISSION_DENIED` pour tous les clients encore sur l'ancien frontend.

---

## 1. IDENTITÉ GIT ET INTÉGRITÉ — `PASS`

| Contrôle | Valeur vérifiée directement | Statut |
|---|---|---|
| Dépôt (`git rev-parse --show-toplevel`) | `C:/Users/yjanvier/Documents/finopsht/finopsht` | PASS |
| Branche active | `main` | PASS |
| `HEAD` local | `3e3f1a2109bd4dc240dcd231c190bacab766dee7` | PASS |
| Parent (`HEAD~1`) | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` | PASS |
| Message exact (`git log -1 --format=%s`) | `fix(notifications): secure targeting and read state` | PASS |
| `origin/main` | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` (exactement 1 commit d'avance localement) | PASS |
| Working tree (fichiers suivis) | Propre (0 fichier modifié) | PASS |
| Index staged | Vide (0 fichier) | PASS |
| `git show --check --stat --oneline HEAD` | Exit `0`, aucune erreur whitespace/conflit | PASS |

---

## 2. VALIDATION DU COMMIT `3e3f1a2109bd4dc240dcd231c190bacab766dee7` — `PASS`

- **Exactement 13 fichiers** (`11 M`, `2 A`, `+1337 / -283`), exclusivement périmètre Gate 18B Notifications, **0 rapport Markdown** :
  1. `M firestore.indexes.json`
  2. `M firestore.rules`
  3. `M src/components/DashboardShell.tsx`
  4. `M src/components/NotificationsCenter.tsx`
  5. `M src/components/notifications/NotificationCard.tsx`
  6. `M src/components/notifications/NotificationCenter.tsx`
  7. `M src/hooks/useNotifications.ts`
  8. `M src/hooks/useRepositories.ts`
  9. `M src/pages/employee/components/MyNotificationsSection.tsx`
  10. `M src/repositories/NotificationRepository.ts`
  11. `M src/types/notifications.ts`
  12. `A src/tests/unit/security/Gate18BNotificationsEmulator.test.ts`
  13. `A src/tests/unit/security/Gate18BNotificationsUnit.test.ts`

---

## 3. ÉTAT DES VALIDATIONS (PREUVES HÉRITÉES DE GATE 18B-R3 — NON RELANCÉES EN R4)

Aucune modification du code n'ayant eu lieu depuis Gate 18B-R3, les preuves suivantes (exécutées en Gate 18B-R3 sur l'état exact aujourd'hui commité dans `3e3f1a21`) restent valides :

- **Firestore Emulator (OpenJDK 21)** (`Gate18BNotificationsEmulator.test.ts` + `Gate12FirestoreRulesEmulator.test.ts`) : **9/9 PASS** (`exit 0`).
- **Tests unitaires Notifications & RBAC** : **37/37 PASS** (`exit 0`).
- **`npx tsc --noEmit`** : **PASS** (`exit 0`).
- **`npm run build`** : **PASS** (`exit 0`).
- **`git diff --check`** / **`git show --check HEAD`** : **PASS** (`exit 0`, re-vérifié en R4).

### Validations restant à exécuter lors/après publication
1. Vérification de l'état `READY` des 3 nouveaux index composites sur Firestore Production (`finopsht` / `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`).
2. Vérification du déploiement Vercel Production (`dpl_*`, SHA `3e3f1a21`, `/api/health`).
3. Vérification de la publication des `firestore.rules` Production.
4. **Tests authentifiés E2E READ-ONLY en Production** par rôle (`OWNER`, `MANAGER`, `AUDITOR`, `EMPLOYEE`, `TELLER`).

---

## 4. ANALYSE CRITIQUE DE COMPATIBILITÉ FIRESTORE

### Comparaison directe `259f4df1` (Production actuelle) vs `3e3f1a21` (Commit local)

- **Ancien frontend (`259f4df1:src/hooks/useNotifications.ts:52-104`) :** exécute **1 seule requête** `where("businessId", "==", currentBusinessId)` + `orderBy("createdAt", "desc")`, sans aucun filtre `targetUserId`, `target_user_id`, `targetRoles` ou `isBroadcast`.
- **Nouveau frontend (`3e3f1a21:src/hooks/useNotifications.ts:112-165`) :** exécute **3 requêtes ciblées** (`orderBy("createdAt", "desc")`) :
  1. `businessId == biz` + `targetUserId == uid`
  2. `businessId == biz` + `targetUserId == ""` + `target_user_id == ""` + `targetRoles array-contains role`
  3. `businessId == biz` + `targetUserId == ""` + `target_user_id == ""` + `isBroadcast == true`
- **Anciennes Rules (`259f4df1:firestore.rules:2492-2525`, identiques à Gate 14D déployé) :** autorisent `allow list` sur `isTenantScoped(getBusinessId(resource.data))` sans contrainte de ciblage ; `user_preferences/{userId}` autorise déjà `read`/`create`/`update` au propriétaire.
- **Nouvelles Rules (`3e3f1a21:firestore.rules:2503-2602` & `893-909`) :** exigent `isNotificationTargetedToActor(resource.data)` sur `allow list` (avec accès directs `data.targetUserId == '' && data.target_user_id == ''`), verrouillent `allow create` à `SUPER_ADMIN`/`OWNER`/`MANAGER`, et ajoutent le plafond `readNotificationIds <= 500` sur `user_preferences/{userId}`.

### Matrice de compatibilité prouvée

| Frontend | Rules | Indexes | Résultat attendu | Justification exacte (code & tests) |
|---|---|---|---|---|
| **Ancien (`259f4df1`)** | **Anciennes (Gate 14D)** | **Anciens (64)** | **FONCTIONNEL (vulnérable P0)** | Requête unique `businessId == biz, orderBy(createdAt desc)` autorisée par `isTenantScoped` et couverte par l'index historique. |
| **Ancien (`259f4df1`)** | **Nouvelles (`3e3f1a21`)** | **Nouveaux (67)** | **CASSE (`PERMISSION_DENIED`)** | L'ancien frontend envoie `where("businessId", "==", biz)` sans filtre de cible. Les nouvelles Rules `allow list` rejettent immédiatement cette requête pour **100 % des utilisateurs non-`SUPER_ADMIN`** (prouvé par `Gate18BNotificationsEmulator.test.ts:201`). **Déployer les Rules avant le Frontend provoquerait une coupure.** |
| **Nouveau (`3e3f1a21`)** | **Anciennes (Gate 14D)** | **Nouveaux (67 READY)** | **FONCTIONNEL — ZÉRO COUPURE** | Les 3 nouvelles requêtes filtrent toutes sur `businessId == biz` (autorisé par les anciennes Rules `isTenantScoped`), utilisent les 3 nouveaux index `READY`, et `user_preferences/{uid}` autorise déjà l'écriture propriétaire. Le filtrage et les 3 flux ciblés fonctionnent intégralement dès l'arrivée du nouveau frontend. |
| **Nouveau (`3e3f1a21`)** | **Nouvelles (`3e3f1a21`)** | **Nouveaux (67 READY)** | **CIBLE FINALE SÉCURISÉE (`PASS`)** | Les 3 requêtes `getDocs()`/`onSnapshot()` sont prouvées compatibles avec `allow list` (Test Emulator #5), les documents contradictoires/historiques sans `target_user_id` sont fail-closed (Test #6), `allow create` est restreint (Test #2) et le plafond `<= 500` est imposé côté serveur (Test #7). |

> **Point d'attention critique sur l'historique `firestore.rules` :**
> Les Rules actuellement en Production datent de Gate 14D (`f676ed7`). Le déploiement de `firestore.rules` depuis `3e3f1a21` publiera conjointement les règles **Gate 17B/17D.0-R** (`51ea3fe`, déjà compatibles avec le frontend Production depuis Gate 17D.2E & 17D.2F-E) **et** les règles **Gate 18B + R3** (`3e3f1a21`).

### Stratégie pour les documents historiques sans `target_user_id` (aucun backfill exécuté)
- `NotificationRepository.create()` écrit déjà systématiquement `target_user_id === targetUserId`.
- Si d'anciens documents rôle/broadcast en Production ne possèdent pas le champ `target_user_id` : ils restent **strictement fail-closed** (non retournés par `where("target_user_id", "==", "")` et rejetés par `data.target_user_id == ''`), **aucune fuite possible**.
- **Aucun backfill n'est requis pour la sécurité.** Si, après tests authentifiés (Étape D), des notifications broadcast/rôle historiques légitimes s'avéraient manquantes, un script de backfill ciblé et audité (`target_user_id: doc.targetUserId ?? ""`) pourra faire l'objet d'une autorisation séparée.

---

## 5. PLAN DE PUBLICATION CONTRÔLÉE (SÉQUENCE ZERO-DOWNTIME)

L'ordre sûr démontré par la matrice est **`A (Indexes) → B (Push / Frontend Vercel) → C (Rules Firestore) → D (Tests authentifiés)`**. Chaque étape requiert une autorisation explicite distincte :

### Étape A — Déploiement exclusif des 3 nouveaux index Firestore *(Autorisation requise #1)*
- Commande cible (lorsque autorisée) : `firebase deploy --only firestore:indexes` sur `finopsht` / `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`.
- Vérification obligatoire : passage à **67/67 index `READY`** (0 index existant supprimé ou altéré).
- Impact Production pendant l'étape : **nul** (ancien frontend + anciennes Rules continuent de fonctionner).

### Étape B — Push contrôlé de `3e3f1a2109bd4dc240dcd231c190bacab766dee7` vers `origin/main` *(Autorisation requise #2 — uniquement après Étape A = 67/67 READY)*
- Déclenche automatiquement le déploiement **Vercel Production** du nouveau frontend.
- Vérifications obligatoires : déploiement `READY` sur le SHA exact `3e3f1a21`, `/api/health` HTTP 200.
- Impact Production pendant l'étape : **zéro coupure** (combinaison `Nouveau Frontend + Anciennes Rules + Nouveaux Indexes READY` validée).

### Étape C — Déploiement exclusif de `firestore.rules` *(Autorisation requise #3 — uniquement après Étape B = Vercel READY)*
- Commande cible (lorsque autorisée) : `firebase deploy --only firestore:rules` sur `finopsht`.
- Note : embarque également les durcissements Gate 17B/17D.0-R (`51ea3fe`) déjà alignés avec le frontend Production.
- Impact : les onglets ouverts sur un ancien bundle avant l'Étape B devront simplement recharger la page (fail-closed sans perte de données).

### Étape D — Tests authentifiés READ-ONLY post-déploiement *(Autorisation requise #4)*
- Validation supervisée en Production pour `OWNER`, `MANAGER`, `AUDITOR`, `EMPLOYEE` et `TELLER` : chargement des 3 flux sans `PERMISSION_DENIED`, marquage lu isolé par utilisateur (`user_preferences/{uid}`), absence d'erreurs console sur `notifications`, et contrôle non-régression Dashboard/PIC/Paie.

---

## 6. RISQUES RÉSIDUELS

1. **`G18BR2-P2-02` (suivi ultérieur) :** les notifications client déclenchées par des rôles non-admin (`PendingBusinessRepository.ts:75`, `ApprovalEngine.ts:76`, `WorkflowEngine.ts:407`) restent absorbées par `console.warn` sans bloquer les workflows métier (migration ultérieure vers Admin SDK serveur).
2. **Onglets clients non rechargés lors de l'Étape C :** tout utilisateur gardant un ancien onglet ouvert entre B et C verra un refus fail-closed sur le flux notifications jusqu'à rafraîchissement du navigateur.
3. **Effet groupé de l'Étape C sur `firestore.rules` :** la publication de `firestore.rules` activera en Production à la fois `51ea3fe` (Gate 17B/17D.0-R) et `3e3f1a21` (Gate 18B+R3) — couvert par les tests Emulator Gate 12/14B/17D/18B et les remédiations frontend déjà en Production (`259f4df1`).

---

## 7. VERDICT & STOP

**Verdict :** `PASS — READY FOR EXPLICIT PUBLICATION AUTHORIZATION`

**STOP OBLIGATOIRE — Aucun `git add`, `git commit`, `git push`, `firebase deploy`, `vercel --prod` ni écriture Production n'a été effectué. En attente de votre autorisation explicite (en commençant par l'Étape A : déploiement exclusif des 3 index Firestore).**
