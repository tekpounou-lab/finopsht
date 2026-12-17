# FINOPS ERP — GATE 18A : NOTIFICATIONS MODULE — FULL FUNCTIONAL & SECURITY AUDIT

**Date :** 2026-12-17  
**Mode :** STRICT READ-ONLY — NO MODIFICATION — NO DEPLOYMENT  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht` (`main`)

---

## 1. Verdict global

**VERDICT : `FAIL`**  
*(3 anomalies critiques **P0** dans `firestore.rules` — IDOR inter-utilisateurs dans le tenant, création arbitraire par tout client, modification arbitraire sans immutabilité de `businessId` — et 5 anomalies **P1** fonctionnelles/sécuritaires majeures rendant le module inapte à une mise en Production sans remédiation ciblée.)*

---

## 2. Identité Git et Production (Phase 0)

| Contrôle | Valeur vérifiée (READ-ONLY) | Statut |
|---|---|---|
| Branche | `main` | PASS |
| `HEAD` local == `origin/main` == `refs/heads/main` distant | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` | PASS |
| Working tree (suivis) / Index staged | Propre / Vide (`git diff --check` `exit 0`) | PASS |
| Déploiement Vercel Production actif | `dpl_8EuHJJMMGKqu3wkGTvLABCVeWSyB` (`Ready`, commit `259f4df`, `https://finopsht.vercel.app`) | PASS |
| Projet Firebase / Base Firestore | `finopsht` / `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` (Plan Spark, pas de Cloud Functions déployées) | PASS |
| `firestore.rules` | `match /notifications/{notificationId}` (`L2493–2523`) et `match /user_preferences/{userId}` (`L893–898`) présents | AUDITED |
| `firestore.indexes.json` | 3 index composites `notifications` (`L291–314` : `(businessId, createdAt DESC)`, `(business_id, created_at DESC)`, `(business_id, read, created_at DESC)`) — **aucun index sur `(businessId, targetUserId, createdAt DESC)`** | PARTIAL |

---

## 3. Cartographie du module Notifications (Phase 1)

| Couche | Fichier | Rôle réel & état |
|---|---|---|
| **UI — Wrapper principal** | `src/components/NotificationsCenter.tsx` | Wrapper mince (17 lignes) vers `src/components/notifications/NotificationCenter.tsx`, monté dans `DashboardShell.tsx:641` (onglet) et `L738` (drawer). |
| **UI — Centre principal** | `src/components/notifications/NotificationCenter.tsx`, `NotificationCard.tsx`, `NotificationToolbar.tsx` | Centre principal branché sur `useNotifications()`, avec fallback vers `events` mémoire. |
| **UI — Cloche & Drawer** | `src/components/DashboardShell.tsx` (`L192, 225–226, 640–649, 722–750`) | Affiche le compteur `realTimeUnreadCount` et ouvre le drawer, mais passe `readIds={[]}` et `setReadIds={() => {}}`. |
| **UI — Espace Employé (déconnecté)** | `src/pages/employee/components/MyNotificationsSection.tsx` | **Concurrent / cassé :** n'utilise ni `useNotifications` ni Firestore `notifications` ; lit uniquement `events` (vide pour `EMPLOYEE`) avec `readIds` en `useState` local non persisté. |
| **UI — Doublon inutilisé** | `src/components/dashboard/components/NotificationCenter.tsx` | Composant drawer statique (75 lignes), non utilisé par `DashboardShell`. |
| **UI — Préférences** | `src/components/admin/settings/sections/NotificationSection.tsx` | Persiste `emailNotificationsEnabled` via `UserProfileRepository` ; toggles In-App / SMS / WhatsApp purement décoratifs (`<div>`) ; affiche `onNotificationCreated (Active)` en dur. |
| **Hooks** | `src/hooks/useNotifications.ts` ; `src/hooks/useRepositories.ts:342` (`useReadNotifications`) | `useNotifications` écoute `notifications` via `useRealtimeSubscription` (`where(businessId == b), orderBy(createdAt desc), limit(200)`) et filtre en mémoire JS. `useReadNotifications` (`user_preferences`) n'est pas relié au centre principal. |
| **Repository & Types** | `src/repositories/NotificationRepository.ts` ; `src/types/notifications.ts` | CRUD direct Client SDK Firestore (`list`, `getById`, `create`, `markAsRead`, `markAllAsRead`, `delete`, `getUnreadCount`). |
| **Moteurs & Diffusion** | `src/modules/workflow/NotificationEngine.ts` ; `src/services/email/EmailNotificationService.ts` | `NotificationEngine.send()` / `broadcastToBusiness()` appelés depuis `ApprovalEngine`, `WorkflowEngine`, `InvitationRepository`, `PendingBusinessRepository`. |
| **Backend API (`server.ts`)** | `server.ts` | **0 route API `/api/notifications/*`**. |
| **Cloud Functions** | `functions/src/index.ts:253–330` (`onNotificationCreated`) | Code présent dans le repo, **non déployé** sur le projet Spark (sans plan Blaze). |
| **Push / PWA** | Aucun (`public/sw.js` absent) | **Non implémenté** (pas de Web Push / FCM). |
| **Tests existants** | `src/tests/NotificationRepository.test.ts` | `9/9 PASS` (unitaires purs sur `parseIsoDate`, `mapDoc`, `matchesFilters` uniquement ; **0 test Firestore Emulator**, **0 test UI/hook**, **0 test RBAC écriture/suppression**). |

---

## 4. Audit fonctionnel End-to-End (Phase 2)

| Fonctionnalité | Statut | Niveau de preuve | Constat réel |
|---|---|---|---|
| **Affichage (Admin/Owner)** | **PARTIAL** | Code présent | Fonctionne via `NotificationCenter`, mais masque les erreurs Firestore sous un état vide. |
| **Affichage (Employee Workspace)** | **FAIL** | Code inspecté | `MyNotificationsSection.tsx` lit `events` (vide pour `EMPLOYEE`) au lieu de `notifications`. |
| **Compteur non lus** | **PARTIAL** | Code inspecté | Calculé côté client sur les 200 derniers docs du tenant ; corrompu dès qu'un autre utilisateur lit une notification de rôle/broadcast (`G18A-P1-01`). |
| **Temps réel** | **PARTIAL** | Code inspecté | `onSnapshot` via `useRealtimeSubscription` actif, mais réabonnement inutile sur changement de filtres UI (`deps` L106). |
| **Marquer comme lu** | **FAIL** | Code inspecté | Écrit un booléen global `read: true` partagé sur le doc (`G18A-P1-01`) ; non persisté dans `MyNotificationsSection` (`G18A-P1-02`). |
| **Tout marquer comme lu** | **FAIL** | Code inspecté | Même défaut global (`writeBatch` sur `read: true` partagé) ; marque uniquement les notifications filtrées visibles. |
| **Suppression** | **FAIL** | Code & Rules | Bouton Corbeille visible pour tous les rôles alors que `firestore.rules:2519` bloque non-admins (`G18A-P1-03`). |
| **Historique & Pagination** | **FAIL** | Code inspecté | Plafonné à `limit(200)` sans pagination (`startAfter` / « Charger plus »). |
| **Navigation (`actionUrl`)** | **FAIL** | Code inspecté | `<a href={notification.actionUrl}>` sans validation de schéma (`javascript:` XSS / open redirect), ne marque pas lu, ne ferme pas le drawer (`G18A-P1-04`). |
| **Persistance** | **PARTIAL** | Code inspecté | Persisté sur `notifications/{id}` (mais partagé entre utilisateurs) ; **non persisté** dans `MyNotificationsSection`. |
| **Doublons / Idempotence** | **FAIL** | Code inspecté | `NotificationRepository.create()` génère toujours un nouvel ID aléatoire sans déduplication par `sourceId`. |
| **Erreurs** | **FAIL** | Code inspecté | `error` ignoré dans `NotificationCenter.tsx:44` ; `NotificationRepository.list()` avale les erreurs et retourne `[]` (`L296`). |
| **Préférences** | **FAIL** | Code inspecté | Seul `emailNotificationsEnabled` est persisté, mais `onNotificationCreated` n'est pas déployée (Spark) ; toggles In-App/SMS/WhatsApp factices. |
| **Mobile / PWA** | **PARTIAL** | Code inspecté | Responsive CSS présent (`max-w-lg`, `flex-col sm:flex-row`), mais 0 Push PWA/FCM. |

---

## 5. Matrice RBAC (Phase 3 — 3 niveaux : UI / Service / Firestore Rules)

| Rôle | Lire notifications d'autrui (Firestore Rules) | Créer notification (Firestore Rules) | Modifier/écraser notification d'autrui (Firestore Rules) | Supprimer (UI vs Rules) |
|---|---|---|---|---|
| `SUPER_ADMIN` | Autorisé (global) | Autorisé | Autorisé | UI: Oui / Rules: Oui |
| `OWNER`, `OWNER_ADMIN`, `ADMIN`, `MANAGER` | Autorisé (tenant) | Autorisé (tenant) | Autorisé (tenant — sans immutabilité `businessId`!) | UI: Oui / Rules: Oui |
| `ACCOUNTANT`, `HR_PAYROLL`, `DIRECTOR`, `HR_MANAGER` | **AUTORISÉ EN RULES (`P0-01` IDOR !)** *(filtré en JS uniquement)* | **AUTORISÉ EN RULES (`P0-02` !)** | **AUTORISÉ EN RULES (`P0-03` !)** | UI: **Oui** / Rules: **Refusé (`P1-03`)** |
| `AUDITOR` *(doit être read-only)* | **AUTORISÉ EN RULES (`P0-01`)** | **AUTORISÉ EN RULES (`P0-02` violation read-only !)** | **AUTORISÉ EN RULES (`P0-03` violation read-only !)** | UI: **Oui** / Rules: **Refusé** |
| `EMPLOYEE` | **AUTORISÉ EN RULES (`P0-01` IDOR !)** | **AUTORISÉ EN RULES (`P0-02` !)** | **AUTORISÉ EN RULES (`P0-03` !)** | UI: **Oui** / Rules: **Refusé** |
| `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER` | **AUTORISÉ EN RULES (`P0-01` IDOR !)** | **AUTORISÉ EN RULES (`P0-02` !)** | **AUTORISÉ EN RULES (`P0-03` !)** | UI: **Oui** / Rules: **Refusé** |
| Rôle inconnu / absent (authentifié dans un tenant) | **AUTORISÉ SI `isTenantScoped`** | **AUTORISÉ SI `isTenantScoped`** | **AUTORISÉ SI `isTenantScoped`** | Refusé |

---

## 6. Matrice de conformité (Phase 7)

| Domaine | Résultat | Preuve | Gravité max |
|---|---|---|---|
| Architecture | **FAIL** | 4 UI concurrentes, `MyNotificationsSection` déconnecté, `user_preferences` orphelin | **P1** |
| Affichage | **PARTIAL** | `NotificationCenter.tsx` OK, `MyNotificationsSection.tsx` vide pour `EMPLOYEE`, erreur cachée | **P1** |
| Temps réel | **PARTIAL** | `useNotifications.ts:97–108` (`deps` excessifs, télécharge tout le tenant) | **P2** |
| Persistance | **FAIL** | Booléen `read` global partagé + `useState` RAM dans `MyNotificationsSection` | **P1** |
| RBAC | **FAIL** | `firestore.rules:2493–2523` (IDOR, création/modification libres, `AUDITOR` non bloqué) | **P0** |
| Isolation tenant | **FAIL** | `firestore.rules:2514–2517` ne verrouille pas `businessId` lors d'`update` | **P0** |
| API | **FAIL** | 0 route `/api/notifications/*` dans `server.ts` ; `onNotificationCreated` non déployée (Spark) | **P2** |
| Sécurité | **FAIL** | `P0-01`, `P0-02`, `P0-03`, `actionUrl` XSS/open redirect (`P1-04`), PII logs email (`P3-03`) | **P0** |
| Mobile/PWA | **PARTIAL** | Layout responsive OK ; 0 Push / Service Worker | **P2** |
| Performance | **PARTIAL** | Télécharge 200 docs/tenant côté client, réabonnements sur filtres UI, pas de pagination | **P2** |

---

## 7. Registre des anomalies classées (P0–P3)

| ID | Prio | Fichier & lignes | Cause racine & Conséquence réelle | Correction minimale recommandée | Tests requis |
|---|---|---|---|---|---|
| **G18A-P0-01** | **P0** | `firestore.rules:2494–2507`, `useNotifications.ts:56–66` | `allow get/list` autorise tout membre `isTenantScoped` ; `useNotifications` charge tout le tenant en navigateur. **Conséquence :** tout `EMPLOYEE`/Teller lit les notifications privées d'`OWNER`/`MANAGER`/collègues. | Restreindre `get`/`list` aux notifications destinées à l'acteur (`targetUserId == uid`, ou `targetRoles` contenant son rôle, ou broadcast sans cible) et filtrer côté requête Firestore (`targetUserId == uid` pour `EMPLOYEE`/Tellers). | Emulator multi-rôles & multi-tenants |
| **G18A-P0-02** | **P0** | `firestore.rules:2509–2512` | `allow create` autorise tout membre du tenant (y compris `EMPLOYEE`, `AUDITOR`, Tellers). **Conséquence :** forgeage de fausses alertes `CRITICAL` / phishing interne. | Restreindre `allow create` client à `isSuperAdmin() \|\| isTenantAdminOrManager(bizId)` (ou Admin SDK backend uniquement) + validation de schéma (interdire `AUDITOR`). | Emulator `create` refusé pour `EMPLOYEE`/`AUDITOR`/Tellers |
| **G18A-P0-03** | **P0** | `firestore.rules:2514–2517` | `allow update` autorise tout membre du tenant à modifier n'importe quel champ, y compris `businessId` (fuite/déplacement cross-tenant) et `title`/`message`/`actionUrl`. | Verrouiller `businessId`/`business_id` immuables, interdire `AUDITOR`, et limiter `update` aux champs de lecture autorisés pour le destinataire légitime uniquement. | Emulator `update` tampering + cross-tenant `businessId` |
| **G18A-P1-01** | **P1** | `NotificationRepository.ts:81, 351–411`, `useNotifications.ts:152–180` | Booléen global `read` sur `notifications/{id}` partagé par tous les destinataires d'une notification de rôle/broadcast. **Conséquence :** un clic « lu » par un manager masque l'alerte au propriétaire. | Stocker l'état lu **par utilisateur** (ex. `user_preferences/{uid}.readNotificationIds` déjà protégé par `firestore.rules:893–898`, ou champ `readBy: Record<uid, timestamp>` avec règle `affectedKeys` strictement limitée à `request.auth.uid`). | Unitaires + Emulator multi-utilisateurs même rôle |
| **G18A-P1-02** | **P1** | `MyNotificationsSection.tsx:18, 21, 51–81` | Déconnecté de `notifications` / `useNotifications`, `readIds` en RAM. **Conséquence :** espace employé toujours vide et non persistant. | Brancher `MyNotificationsSection` sur `useNotifications(employee.business_id)` (self-scoped) et supprimer le state local `readIds`. | Test composant + Emulator `EMPLOYEE` |
| **G18A-P1-03** | **P1** | `NotificationCenter.tsx:211`, `NotificationCard.tsx:220–229` | Bouton suppression affiché à tous les rôles malgré refus `firestore.rules:2519`. | Conditionner `onDelete` à `isTenantAdminOrManagerRole(currentRole)`. | Test RBAC UI par rôle |
| **G18A-P1-04** | **P1** | `NotificationCard.tsx:188–196` | `<a href={notification.actionUrl}>` sans sanitization (vecteur `javascript:` XSS / open redirect), pas de `markAsRead` au clic. | Valider `actionUrl` (autoriser uniquement chemin interne `/` ou `https://` sûr), marquer lu au clic et fermer le drawer. | Tests unitaires URL malveillantes (`javascript:`, `data:`) |
| **G18A-P1-05** | **P1** | `NotificationCenter.tsx:44, 199–242`, `NotificationRepository.ts:295–296` | `error` ignoré dans l'UI (affiche faussement « Aucune notification »). | Afficher un bandeau d'erreur explicite avec bouton « Réessayer » (`refresh()`) dès que `error !== null`. | Test état erreur & retry |
| **G18A-P2-01** | **P2** | `NotificationSection.tsx:69, 91–122, 138` | Affiche `onNotificationCreated (Active)` alors que Spark n'exécute pas Cloud Functions v2 ; toggles In-App/SMS/WhatsApp non interactifs. | Afficher honnêtement l'état réel (In-App actif, Email/SMS/WhatsApp « Non configuré sur ce plan ») et retirer les faux toggles. | Test rendu paramètres |
| **G18A-P2-02** | **P2** | `DashboardShell.tsx:646–647, 743–744`, `src/components/dashboard/components/NotificationCenter.tsx` | Doublon inutilisé, props no-op `readIds={[]}`, double montage de `useNotifications`. | Supprimer le doublon inutilisé et les props morts ; partager le flux de `useNotifications`. | Test non-régression |
| **G18A-P2-03** | **P2** | `useNotifications.ts:103, 106`, `NotificationRepository.ts:318–346` | Réabonnement sur filtres UI (`deps`), pas de pagination >200, pas d'idempotence sur `sourceId`. | Retirer `filterType`/`filterRead`/`datePreset` de `deps` ; ajouter déduplication déterministe par `sourceId` ; ajouter pagination « Charger plus ». | Tests unitaires |
| **G18A-P3-01..03** | **P3** | `NotificationCenter.tsx:30, 158`, `DashboardShell.tsx:643`, `EmailNotificationService.ts:121, 152, 164` | Badge « RLS Securisé » trompeur, défauts `OWNER`/`usr_1`, emails en clair dans `console.log`. | Retirer le badge trompeur, passer en défaut fail-closed `UNASSIGNED`, masquer les emails dans les logs via `LogSanitizer`. | Tests unitaires |

---

## 8. Résultats des tests existants (Phase 5)

- **Commande exécutée :** `npx vitest run src/tests/NotificationRepository.test.ts`
- **Résultat :** **`9/9 PASS`** (`exit 0`, `1.41s`).
- **Limites constatées :** ce fichier ne teste que `parseIsoDate`, `mapDoc` et `matchesFilters` en mémoire — **0 test Firestore Emulator**, **0 test RBAC écriture/suppression**, **0 test `useNotifications`**, **0 test `NotificationCenter` / `MyNotificationsSection`**.

---

## 9. Plan de remédiation orienté Production (Phase 8)

1. **Lot 1 (P0 — Sécurité & Isolation, bloquant Production) :**
   - Durcir `firestore.rules:2493–2523` (`G18A-P0-01`, `P0-02`, `P0-03`) + ajouter index composite `(businessId ASC, targetUserId ASC, createdAt DESC)` si nécessaire.
   - Ajouter une suite Firestore Emulator dédiée (`Gate18BNotificationsEmulator.test.ts`) couvrant les 15 rôles et l'isolation inter-tenants.
2. **Lot 2 (P1 — Fonctionnel & Sécurité UI) :**
   - Passer l'état lu par utilisateur via `user_preferences/{uid}.readNotificationIds` (`G18A-P1-01`).
   - Connecter `MyNotificationsSection.tsx` à `useNotifications` (`G18A-P1-02`).
   - Garder le bouton supprimer par `isTenantAdminOrManagerRole` (`G18A-P1-03`).
   - Sanitizer `actionUrl` + marquer lu au clic (`G18A-P1-04`).
   - Afficher l'état d'erreur + bouton Réessayer dans `NotificationCenter.tsx` (`G18A-P1-05`).
3. **Lot 3 (P2/P3 — Fiabilité & Nettoyage) :**
   - Corriger les informations trompeuses dans `NotificationSection.tsx` (`G18A-P2-01`).
   - Supprimer le doublon `src/components/dashboard/components/NotificationCenter.tsx`, nettoyer `deps` et ajouter l'idempotence `sourceId` (`G18A-P2-02`, `P2-03`).

---

## 10. Conclusion opérationnelle (Section 14)

1. **Le module Notifications fonctionne-t-il réellement ?** **Partiellement pour `OWNER`/`MANAGER` (affichage temps réel uniquement), mais cassé pour `EMPLOYEE` (`MyNotificationsSection` vide/non persistant), cassé sur l'état lu partagé, et vulnérable côté Firestore Rules.**
2. **Peut-on le mettre à disposition des utilisateurs en l'état ?** **NON (`FAIL`)** — 3 vulnérabilités P0 (IDOR inter-utilisateurs, création et modification arbitraires par tout membre du tenant, `businessId` mutable) et 5 défauts P1 bloquent la mise en service.
3. **Quels sont les blocages P0/P1 ?** `G18A-P0-01` (IDOR lecture), `G18A-P0-02` (création libre), `G18A-P0-03` (modification arbitraire + `businessId` mutable), `G18A-P1-01` (`read` partagé global), `G18A-P1-02` (`MyNotificationsSection` déconnecté), `G18A-P1-03` (suppression non gardée en UI), `G18A-P1-04` (`actionUrl` non validé), `G18A-P1-05` (erreurs masquées).
4. **Quelle est la correction minimale à implémenter en premier ?** **Lot 1 + Lot 2** : durcissement de `match /notifications/{notificationId}` dans `firestore.rules` + état lu par utilisateur via `user_preferences/{uid}` + branchement de `MyNotificationsSection` + sanitization `actionUrl` + état d'erreur explicite + suite Emulator complète.
5. **Prochain prompt de remédiation ciblée recommandé :** **« Gate 18B — Remédiation locale ciblée P0/P1 du module Notifications (règles Firestore, état lu par utilisateur, MyNotificationsSection, sanitization actionUrl, état erreur et suite Emulator/unitaires) — LOCAL-ONLY sans commit ni déploiement »**.

---

**Confirmation STRICT READ-ONLY :** aucun code, aucune règle Firestore, aucun index, aucune configuration et aucune donnée Production n'ont été modifiés ; aucun commit, push ni déploiement n'a été exécuté. Arrêt immédiat en attente d'une autorisation explicite.
