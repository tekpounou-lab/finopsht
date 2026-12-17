# FINOPS ERP — GATE 18B : NOTIFICATIONS — P0/P1 REMEDIATION REPORT

**Date :** 2026-12-17  
**Mode :** LOCAL-ONLY — NO COMMIT — NO PUSH — NO DEPLOYMENT  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht` (`main`)  
**Verdict :** **`PASS`** *(3/3 vulnérabilités P0 et 5/5 anomalies P1 corrigées et démontrées par `85/85` tests automatisés dont `18/18` Firestore Emulator, `npx tsc --noEmit` PASS et `npm run build` PASS)*

---

## 1. SHA initial et final

| Contrôle | Initial | Final |
|---|---|---|
| Branche | `main` | `main` |
| `HEAD` local | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` |
| `origin/main` | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` |
| Index staged | Vide | Vide (aucun `git add`, commit ou push) |

---

## 2. Fichiers modifiés et créés (13 fichiers)

**Modifiés (11 fichiers, `+595 / -281` lignes) :**
1. `firestore.rules` (`+67/-21` — bloc `match /notifications/{notificationId}` uniquement ; aucune autre collection modifiée).
2. `firestore.indexes.json` (`+29/-0` — 3 index composites requis pour les requêtes scopées `notifications`).
3. `src/types/notifications.ts` (`+2/-0` — champ explicite `isBroadcast?: boolean`).
4. `src/repositories/NotificationRepository.ts` (`+100/-9` — `sanitizeNotificationActionUrl`, `mergeReadNotificationIds`, `MAX_PERSISTED_READ_NOTIFICATION_IDS=500`, `isBroadcast` explicite, propagation d'erreur dans `list()`).
5. `src/hooks/useRepositories.ts` (`+5/-1` — plafonnement dédupliqué à 500 IDs dans `useReadNotifications`).
6. `src/hooks/useNotifications.ts` (refonte ciblée en 3 flux Firestore scopés alignés Rules + état lu individuel via `user_preferences/{uid}` + préservation des données en cas d'erreur + suppression des `deps` de filtres UI + `classifyNotificationError`).
7. `src/components/notifications/NotificationCard.tsx` (`+13/-2` — sanitization `actionUrl`, `markAsRead` au clic, fermeture drawer via `onNavigate`).
8. `src/components/notifications/NotificationCenter.tsx` (`+41/-5` — défaut fail-closed `UNASSIGNED`, bouton suppression gardé par `isTenantAdminOrManagerRole`, bandeau d'erreur explicite + bouton « Réessayer »).
9. `src/components/NotificationsCenter.tsx` (`+1/-0` — prop `onCloseDrawer`).
10. `src/components/DashboardShell.tsx` (`+1/-0` — passage de `onCloseDrawer={() => setIsNotificationsOpen(false)}`).
11. `src/pages/employee/components/MyNotificationsSection.tsx` (branché sur `useNotifications(employee.business_id)`, suppression du state RAM `readIds`, états loading/error+retry/empty).

**Créés (2 nouveaux fichiers de tests) :**
12. `src/tests/unit/security/Gate18BNotificationsEmulator.test.ts` (4 suites complètes Emulator couvrant READ/CREATE/UPDATE/DELETE/PREFERENCES sur 11 identités et 2 tenants).
13. `src/tests/unit/security/Gate18BNotificationsUnit.test.ts` (7 tests couvrant `actionUrl`, `mergeReadNotificationIds`, `isBroadcast` explicite, garde suppression RBAC, `classifyNotificationError`, `MyNotificationsSection` et `NotificationCenter`).

---

## 3. Correction de chaque anomalie P0 / P1

| ID Gate 18A | Priorité | Correction implémentée | Preuve |
|---|---|---|---|
| **G18A-P0-01** | **P0** | Suppression de `isTenantScoped` seul dans `firestore.rules` (`get`/`list`) → `isNotificationTargetedToActor(data)` (destinataire direct `targetUserId == uid`, ou rôle `targetRoles` sans `targetUserId`, ou `isBroadcast == true` explicite) + 3 requêtes scopées dans `useNotifications.ts` + 3 index composites. | `Gate18BNotificationsEmulator` #1 (`PASS`) |
| **G18A-P0-02** | **P0** | `allow create` restreint à `isSuperAdmin() \|\| isTenantAdminOrManager(bizId)` + validation stricte `isValidNotificationCreate` (tenant cohérent, cible obligatoire, titre ≤ 200, message ≤ 2000, type/sévérité valides). `EMPLOYEE`, `AUDITOR` et les 4 Tellers refusés. | `Gate18BNotificationsEmulator` #2 (`PASS`) |
| **G18A-P0-03** | **P0** | `allow update` interdit tout tampering (`businessId`, `title`, `message`, `targetUserId`, `actionUrl` immuables), bloque `AUDITOR` et les non-destinataires, limite strictement via `diff().affectedKeys().hasOnly(['read', 'readAt', 'read_at', 'updatedAt', 'updated_at'])` aux notifications personnelles uniquement. | `Gate18BNotificationsEmulator` #3 (`PASS`) |
| **G18A-P1-01** | **P1** | Persistance individuelle par utilisateur dans `user_preferences/{uid}.readNotificationIds` (plafonné à 500 IDs, dédupliqué, `merge: true`), sans toucher au booléen global des notifications partagées. | `Gate18BNotificationsUnit` + `Emulator` #3 (`PASS`) |
| **G18A-P1-02** | **P1** | `MyNotificationsSection.tsx` branché sur `useNotifications(employee.business_id)` (flux scopé, persistance individuelle, états loading/empty/error/retry). | `Gate18BNotificationsUnit` + `Gate15D` (`PASS`) |
| **G18A-P1-03** | **P1** | Bouton Supprimer dans `NotificationCenter.tsx` conditionné par la fonction canonique `isTenantAdminOrManagerRole(currentRole)` (doublé par `firestore.rules`). | `Gate18BNotificationsUnit` + `Emulator` #4 (`PASS`) |
| **G18A-P1-04** | **P1** | `sanitizeNotificationActionUrl()` rejette `javascript:`, `data:`, `vbscript:`, `http:`, `//`, domaines externes non autorisés, caractères de contrôle et antislash ; marque lu + ferme le drawer au clic. | `Gate18BNotificationsUnit` (`PASS`) |
| **G18A-P1-05** | **P1** | Bandeau d'erreur explicite (`PERMISSION_DENIED` / `NETWORK` / `UNEXPECTED`) + bouton « Réessayer » (`refresh()`) dans `NotificationCenter.tsx` et `MyNotificationsSection.tsx`, préservation des données déjà chargées, propagation d'erreur dans `NotificationRepository.list()`. | `Gate18BNotificationsUnit` (`PASS`) |

---

## 4. Nouvelle politique Firestore (`notifications` & `user_preferences`)

- **Lecture (`get`/`list`) :** uniquement `SUPER_ADMIN` ou membre du tenant (`isTenantScoped`) ciblé par `targetUserId == uid`, ou par `targetRoles` contenant son rôle (avec `targetUserId == ''`), ou par `isBroadcast == true` explicite (avec `targetUserId == ''`). Une notification sans destinataire ni `isBroadcast: true` n'est **jamais** publique.
- **Création (`create`) :** `SUPER_ADMIN` ou `isTenantAdminOrManager(bizId)` uniquement, avec validation de schéma `isValidNotificationCreate`.
- **Modification (`update`) :** immuabilité totale du contenu métier et du tenant ; seul le destinataire direct non-`AUDITOR` peut mettre à jour `['read', 'readAt', 'read_at', 'updatedAt', 'updated_at']` sur sa notification personnelle.
- **Suppression (`delete`) :** `SUPER_ADMIN` ou `isTenantAdminOrManager(bizId)` uniquement.
- **État lu individuel (`user_preferences/{uid}`) :** lecture/écriture strictement réservées à `request.auth.uid == userId || isSuperAdmin()` (`firestore.rules:893–898`, inchangé), limité à 500 IDs récents (`merge: true`, préservant tous les autres champs de préférences).

---

## 5. Matrice RBAC (Notifications après Gate 18B)

| Rôle | Lecture perso / rôle / broadcast | Lecture d'un autre user / autre tenant | Création | Modification contenu / `businessId` | Marquage lu individuel (`user_preferences/{uid}`) | Suppression (UI & Rules) |
|---|---|---|---|---|---|---|
| `SUPER_ADMIN` | Autorisé | Global | Autorisé | Autorisé | Autorisé | Autorisé |
| `OWNER`, `OWNER_ADMIN`, `ADMIN`, `MANAGER` | Autorisé (propre + rôle + broadcast) | **Refusé** | Autorisé (tenant) | **Refusé** | Autorisé | Autorisé (tenant) |
| `ACCOUNTANT`, `HR_PAYROLL`, `DIRECTOR`, `HR_MANAGER` | Autorisé (propre + rôle + broadcast) | **Refusé** | **Refusé** | **Refusé** | Autorisé | **Refusé** |
| `AUDITOR` | Autorisé (propre + `AUDITOR` + broadcast) | **Refusé** | **Refusé** | **Refusé** (`notifications` 100 % read-only) | Autorisé (préférence UI propre) | **Refusé** |
| `EMPLOYEE` | Autorisé (propre + `EMPLOYEE` + broadcast) | **Refusé** | **Refusé** | **Refusé** | Autorisé | **Refusé** |
| `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER` | Autorisé (propre + rôle + broadcast) | **Refusé** | **Refusé** | **Refusé** | Autorisé | **Refusé** |

---

## 6. Résultats des validations techniques (Section 12)

| Catégorie | Commande | Résultat | Exit |
|---|---|---|---|
| **Tests unitaires Notifications** | `npx vitest run src/tests/unit/security/Gate18BNotificationsUnit.test.ts src/tests/NotificationRepository.test.ts` | **16/16 PASS** (`7` + `9`) | `0` |
| **Tests RBAC & Non-régression** | `npx vitest run src/tests/unit/security/Gate17D2FRRemediation.test.ts src/tests/unit/security/Gate17D2CR2EmployeeOwnPayroll.test.ts src/tests/unit/security/Gate15DEmployeeWorkspaceAndQrExport.test.ts src/tests/unit/security/RbacStep1PermissionMatrices.test.ts` | **51/51 PASS** (`10` + `11` + `12` + `18`) | `0` |
| **Tests Firestore Emulator (OpenJDK 21)** | `npx firebase-tools emulators:exec --only firestore --project finops-gate18b-notif-test "npx vitest run --environment node --no-file-parallelism src/tests/unit/security/Gate18BNotificationsEmulator.test.ts src/tests/unit/security/Gate17D2FRFirestoreEmulator.test.ts src/tests/unit/security/Gate17D2CR2EmployeeOwnPayrollEmulator.test.ts src/tests/unit/security/Gate17BFirestoreRulesEmulator.test.ts"` | **18/18 PASS** (`4` + `4` + `7` + `3`) | `0` |
| **TypeScript** | `npx tsc --noEmit` | **PASS** (0 erreur) | `0` |
| **Build Production** | `npm run build` | **PASS** (`dist/`, `dist/server.cjs`, `api/_server.cjs`) | `0` |
| **Vérification statique Git** | `git diff --check` | **PASS** (0 erreur) | `0` |

---

## 7. Anomalies restantes, risques et limites

- **Ordre de déploiement critique en Production :** les 3 nouveaux index composites (`firestore.indexes.json`) devront être déployés et `READY` **avant** ou en même temps que le frontend `useNotifications.ts` et les nouvelles `firestore.rules` (sinon les 3 requêtes scopées `orderBy("createdAt", "desc")` retourneront `failed-precondition`).
- **Documents historiques existants :** d'anciennes notifications Production créées sans champ `targetUserId: ""` ni `isBroadcast: true` ne seront plus retournées par les nouvelles requêtes scopées (comportement fail-closed voulu pour éliminer l'IDOR).
- **Anomalies P2/P3 Gate 18A non incluses (hors périmètre P0/P1) :** `NotificationSection.tsx` (affichage Spark vs `onNotificationCreated`), suppression du doublon inutilisé `src/components/dashboard/components/NotificationCenter.tsx`, pagination au-delà de 100/flux, idempotence `sourceId`, masquage PII dans `EmailNotificationService.ts`.

---

## 8. Prochain gate recommandé & Stop-Gate

- **Prochain gate recommandé :** **Gate 18B-R2 — Réconciliation indépendante STRICT READ-ONLY** du changeset local (13 fichiers), puis staging/commit contrôlé et plan de déploiement ordonné (**1. Index Firestore → 2. Frontend Vercel → 3. `firestore.rules`**).
- **Stop-Gate respecté :** aucun commit, aucun push, aucun déploiement Vercel ou Firebase, aucune modification Production et aucun test authentifié Production n'ont été exécutés.
