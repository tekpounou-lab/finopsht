# FINOPS ERP — Rapport : Correction Email Utilisateur Existant & Synchronisation des Invitations

> **Dernière mise à jour (Final Validation Gate)** : 2026-12-12  
> **Périmètre** : Vérification locale uniquement. Aucune modification Production, aucun envoi d'email réel, aucun `git commit` / `git push`, aucun déploiement, aucune modification des rôles ni de `firestore.rules`.

---

## 1. Résumé & Verdict Final

- **Verdict Final Validation Gate** : **`READY WITH BLOCKERS`**
- **Synthèse** :
  - **Validations techniques (après dernier correctif)** : `npm run lint` (`tsc --noEmit`) **PASS** (0 erreur), `npm run build` **PASS** (Vite + esbuild `dist/server.cjs` & `api/_server.cjs`), `UserEmailChangeAndInvitationSync.test.ts` **12/12 PASS**, `InvitationAcceptanceP0.test.ts` **16/16 PASS**.
  - **Sécurité RBAC, multi-tenant, UID-first et `firestore.rules`** : **PASS**.
  - **Bloqueurs identifiés lors de la gate finale (avant commit / mise en production)** :
    1. **Bloqueur P1 (Scénario B — Non-idempotence des invitations en reprise post-échec Custom Claims)** : lors d'un retry après `PARTIAL_SYNC_FAILURE` sur Custom Claims (`UserEmailSyncAdminService.ts` L.771/L.830/L.901), la nouvelle invitation déjà créée pour `normalizedNewEmail` est sélectionnée dans `livePending`, révoquée et remplacée par une 2ᵉ invitation au lieu d'être conservée intacte.
    2. **Bloqueur P1 (Scénario A — Résolution de `oldEmail` lors d'un retry après échec Firestore post-Auth)** : dans `UserEmailSyncAdminService.ts` (L.526–544), si Firebase Auth est déjà mis à jour et que Firestore échoue, au retry `oldEmail` est lu en priorité depuis `existingAuthUser.email` (déjà égal à `newEmail`) au lieu des emails Firestore pré-existants (`empData.email` / `userData.email`), pouvant manquer des invitations héritées indexées uniquement par ancien email et omettre l'ancien email dans `email_history`. Scénario A non couvert par un test automatisé.
    3. **Bloqueur P1 (Canal d'envoi & Scénarios D/F — Absence d'envoi d'email réel et d'envoi du lien de vérification Firebase Auth)** : seul le document Firestore `invitations/{id}` est créé. Aucun email d'invitation n'est mis en file ni envoyé, et aucun appel à `sendEmailVerification` (client) ni `generateEmailVerificationLink` (serveur) n'existe dans l'application alors que `acceptInvitation()` impose `emailVerified === true` (`403 EMAIL_VERIFICATION_REQUIRED`) après que `adminAuth.updateUser` a mis `emailVerified: false`.

---

## 2. Résultats Techniques Réels (Exécutés après le dernier correctif)

### 2.1 `npm run lint`
- **Commande** : `npm run lint` (`tsc --noEmit`)
- **Code de sortie** : `0` (**PASS**)
- **Sortie réelle** :
  ```text
  > react-example@0.0.0 lint
  > tsc --noEmit
  ```

### 2.2 `npm run build`
- **Commande** : `npm run build`
- **Code de sortie** : `0` (**PASS**)
- **Sortie réelle (résumé vérifié)** :
  ```text
  ✓ built in 35.55s
    dist/server.cjs      1.2mb
    dist/server.cjs.map  2.1mb
  ⚡ Done in 304ms
    api/_server.cjs      1.2mb
    api/_server.cjs.map  2.1mb
  ⚡ Done in 303ms
  ```

### 2.3 Tests Vitest ciblés
1. **Commande** : `npx vitest run --maxWorkers=1 src/tests/unit/security/UserEmailChangeAndInvitationSync.test.ts`
   - **Code de sortie** : `0` (**PASS**)
   - **Sortie réelle** :
     ```text
     ✓ src/tests/unit/security/UserEmailChangeAndInvitationSync.test.ts (12 tests) 268ms
      Test Files  1 passed (1)
           Tests  12 passed (12)
        Duration  3.10s
     ```
2. **Commande** : `npx vitest run --maxWorkers=1 src/tests/unit/security/InvitationAcceptanceP0.test.ts`
   - **Code de sortie** : `0` (**PASS**)
   - **Sortie réelle** :
     ```text
     ✓ src/tests/unit/security/InvitationAcceptanceP0.test.ts (16 tests) 285ms
      Test Files  1 passed (1)
           Tests  16 passed (16)
        Duration  4.32s
     ```

*(Note : lors de l'exécution précédente avant ce gate, 4 autres suites de sécurité avaient également passé — `P0FinalHardeningInvitationClaims.test.ts`, `InvitationPostAcceptResolution.test.ts`, `P0ApiFirestoreRemediation.test.ts`, `SettingsRbacAndGovernance.test.ts` — non relancées durant ce gate qui ciblait spécifiquement les 4 commandes demandées.)*

---

## 3. Audit des Scénarios Critiques de Synchronisation Partielle (A à F)

| Scénario | État réel | Garantie UID / doublon / rôle / tenant | Reprise idempotente & État admin | Constat technique exact (code vérifié) |
|---|---|---|---|---|
| **A. Firebase Auth mis à jour, Firestore échoue** | **PARTIAL (Bloqueur P1)** | Aucun nouvel UID, aucun doublon Auth, aucun rôle/tenant perdu (rollback atomique Firestore) | État explicite `502 PARTIAL_SYNC_FAILURE` (`authSyncStatus: "SYNCED"`, `firestoreSyncStatus: "FAILED"`, `requiresRetry: true`). **Reprise imparfaite** sur anciens emails | `UserEmailSyncAdminService.ts` L.664–999 : `db.runTransaction` rollback totalement en cas d'échec. **Défaut détecté (L.526–544)** : au retry, `existingAuthUser.email` vaut déjà `newEmail` et est prioritaire sur `empData.email`/`userData.email`, donc `oldEmail === newEmail`. Les invitations liées par `employeeId`/`firebase_uid` sont trouvées, mais une invitation héritée indexée uniquement par ancien email serait manquée et `email_history` peut omettre l'ancien email. Aucun test automatisé ne simule encore l'échec de `db.runTransaction` + retry. |
| **B. Firebase Auth + Firestore mis à jour, Custom Claims échouent** | **FAIL sur idempotence retry (Bloqueur P1)** | Aucun nouvel UID, aucun doublon Auth, aucun rôle/tenant perdu | État explicite `502 PARTIAL_SYNC_FAILURE` (`claimsSyncStatus: "FAILED"`, `customClaimsSynced: false`, `requiresRetry: true`). **Retry NON idempotent sur les invitations** | `UserEmailSyncAdminService.ts` L.1001–1109 marque `customClaimsSynced: false` et `emailSyncStatus: "PARTIAL_FAILURE"`. **Défaut détecté (L.574–583, L.771, L.830, L.901)** : au retry avec le même `newEmail`, `userDocNeedsUpdate === true` force la ré-entrée dans la transaction, où `livePending` inclut la nouvelle invitation `PENDING` déjà créée à l'essai 1 pour `normalizedNewEmail` → le retry la révoque et crée une **2ᵉ invitation**. Le test 14 ne vérifiait pas `createdInvitationId === null` au retry. |
| **C. Invitation révoquée, création de la nouvelle échoue** | **PASS (Atomique)** | Aucun nouvel UID, aucun doublon, aucun rôle/tenant perdu | Rollback transactionnel complet + `502 PARTIAL_SYNC_FAILURE` (`requiresRetry: true`) | `UserEmailSyncAdminService.ts` L.747–953 : `transaction.set(invitations/{replacementId}, ...)` (L.896) et `transaction.update(oldInv.ref, { status: "REVOKED", ... })` (L.902) s'exécutent dans la **même transaction Firestore**. L'ancienne invitation ne peut jamais être révoquée sans création atomique de la nouvelle. |
| **D. Nouvelle invitation créée, envoi de l'email échoue** | **NON COUVERT (Bloqueur P1)** | Aucun nouvel UID, aucun rôle/tenant perdu | Aucun statut `emailDeliveryStatus` distinct n'existe encore | Aucun envoi d'email n'est exécuté par `UserEmailSyncAdminService` ni par `InvitationService` ni par Cloud Function sur `invitations/{id}` (voir Section 4). Le cas d'échec d'envoi email post-création ne peut donc pas être déclenché ni repris aujourd'hui. |
| **E. Utilisateur déjà connecté avec son ancien token après changement d'email** | **PASS (avec nuance dégradée)** | Aucun nouvel UID, aucun doublon, aucun rôle/tenant perdu | `revokeRefreshTokens(uid)` révoque la session ; `verifyIdToken(token, true)` rejette l'ancien token en `401 TOKEN_REVOKED` | `UserEmailSyncAdminService.ts` L.670–672 appelle `adminAuth.revokeRefreshTokens(resolvedUid)` (attention : `.catch(() => {})` avale silencieusement un éventuel échec). `serverAuthMiddleware.ts` L.86–131 vérifie `checkRevoked = true` et retourne `401 TOKEN_REVOKED`. **Nuance** : en cas de panne Identity Toolkit (`auth/internal-error`), le fallback `verifyIdToken(token, false)` laisse passer l'ancien JWT jusqu'à expiration (≤ 1 h) car le middleware ne compare pas `decodedToken.email` avec `users/{uid}.email`. Pas encore de test dédié sur `TOKEN_REVOKED`. |
| **F. Reconnexion avec le nouvel email vérifié** | **PASS côté API/Orchestrateur, BLOQUÉ côté parcours vérification email** | Même UID conservé, aucun doublon, rôles/branche/département/permissions/tenant préservés | Acceptation `200 OK` + idempotence prouvée (tests 4/5/8/9/11) ; accès actif préservé sans nouvelle invitation (tests 6/7) | Côté backend, `InvitationService.acceptInvitation()` refuse `emailVerified !== true` (`403 EMAIL_VERIFICATION_REQUIRED`) et active proprement avec `emailVerified === true` en réutilisant le même UID/employeeId/membershipId. Côté `EnterpriseIdentityOrchestrator`, un utilisateur déjà `ACTIVE` se reconnecte via UID (`employee_id` / `firebase_uid`) sans repasser par l'onboarding invitation. **Bloqueur fonctionnel** : aucun flux dans l'application n'envoie l'email de vérification Firebase Auth pour faire passer `emailVerified` de `false` à `true` (hors fournisseurs OAuth comme Google). |

---

## 4. Audit du Canal d'Envoi (Invitations & Vérification Email)

Vérification exhaustive sur `src/`, `server.ts`, `functions/src/index.ts`, `functions/index.js` :

| Étape du cycle d'envoi | Statut réel dans FINOPS ERP | Preuve dans le code |
|---|---|---|
| **1. Invitation créée (persistance Firestore)** | **EFFECTIF** | `UserEmailSyncAdminService.changeUserEmail()` (L.896), `InvitationService.sendInvitation()` (L.184), `InvitationLifecycleService.createInvitation()` (L.156) écrivent le document `invitations/{inviteId}` dans Firestore. |
| **2. Email mis en file d'envoi** | **ABSENT** | Aucune collection de file email (`mail`, `email_queue`) ni création de document dans `notifications/` lors de la création ou du remplacement d'une invitation. Le seul trigger Cloud Function existant (`functions/src/index.ts:253`, `onNotificationCreated`) écoute `notifications/{notificationId}` et **non** `invitations/{inviteId}`. |
| **3. Email effectivement envoyé** | **ABSENT** | `src/services/email/EmailNotificationService.ts` implémente Resend (`RESEND_API_KEY`), SendGrid (`SENDGRID_API_KEY`) et un mode `SIMULATED`, **mais n'est appelé nulle part** dans le projet (`0` import/appelant). De même, **aucun appel** à `sendEmailVerification()` (client Firebase Auth) ni à `adminAuth.generateEmailVerificationLink()` (Admin SDK) n'existe dans tout le dépôt. |
| **4. Email reçu (confirmation de délivrance / bounces)** | **INDISPONIBLE** | Aucun webhook fournisseur (Resend/SendGrid) ni suivi de délivrance/rebond n'est implémenté. |

### Exactitude des statuts exposés (anti-faux succès)
- `UserEmailSyncAdminService.ts` (L.1115) affiche `"nouvelle invitation sécurisée générée"` et **ne prétend pas** qu'un email a été envoyé.
- **Point d'amélioration recommandé** : exposer un champ structuré `emailDeliveryStatus: "NOT_DISPATCHED_FIRESTORE_ONLY" | "QUEUED" | "SENT" | "FAILED"` dans la réponse API et dans l'UI (`EditEmployeeDialog` / `InvitationManagement`) afin que l'administrateur sache explicitement si le lien doit être transmis manuellement ou si un email a réellement été envoyé.
- *(À noter : sur le flux préexistant `InvitationService` / `InvitationManagement`, l'action d'audit `"INVITATION_SENT"` et le toast `"Invitation relancée avec succès"` existent alors que seul Firestore est écrit.)*

---

## 5. Audit des Permissions, Tenant & Anti-Élévation de Privilèges

Vérification effectuée sur `server.ts` (L.2067–2155), `serverAuthMiddleware.ts` (L.345–653), `UserEmailSyncAdminService.ts` (L.6–28, L.174–197, L.219–272, L.346–431), `InvitationService.ts`, et `firestore.rules` (L.1188–1223) :

1. **Contrôle des rôles autorisés (serveur)** :
   - Route protégée par `authenticateToken` (vérification token Firebase Auth, compte non suspendu, entreprise active, cohérence claims ↔ profil Firestore).
   - Seuls `SUPER_ADMIN`, `OWNER`, `ADMIN`, `MANAGER` peuvent invoquer le changement d'email (`EMAIL_CHANGE_ALLOWED_ACTOR_ROLES`).
   - Tous les autres rôles (`EMPLOYEE`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `ACCOUNTANT`, `SUPERVISOR`, `AUDITOR`) sont rejetés en **`403 FORBIDDEN_EMAIL_CHANGE_ROLE`** (validé par test 12).
2. **Isolation multi-tenant (`business_id`)** :
   - Un acteur non-`SUPER_ADMIN` est verrouillé sur `req.user.business_id` via `resolveServerRouteTenant` ET revérifié contre `users/{uid}.business_id` et `employees/{id}.business_id`.
   - Un `OWNER` de `biz_beta` tentant de modifier un utilisateur de `biz_acme` (par UID, `employeeId`, `body.businessId` ou header `x-business-id`) est rejeté en **`403 CROSS_TENANT_ACCESS_DENIED`** / **`403 FORBIDDEN_TENANT_ACCESS`** (validé par test 12).
3. **Hiérarchie des rôles & impossibilité d'auto-élévation** :
   - Aucun rôle non-`SUPER_ADMIN` ne peut modifier un `SUPER_ADMIN` (`403 FORBIDDEN_TARGET_PRIVILEGE`).
   - `MANAGER` ne peut modifier que des rôles strictement inférieurs à `MANAGER` (ou son propre compte) ; tentative sur un `OWNER` rejetée en **`403 FORBIDDEN_TARGET_PRIVILEGE`** (validé par test 12).
   - `ADMIN` ne peut pas modifier un `OWNER` ni un `SUPER_ADMIN` (`targetRole !== "OWNER" && actorRank >= targetRank`).
   - **Zéro vecteur d'élévation de privilèges** : l'endpoint `/api/users/change-email` n'accepte aucun champ `role`, `permissions`, `operational_profile` ou `business_id` de destination pour muter les droits. Il préserve strictement le rôle, le tenant, la succursale, le département et les permissions déjà présents dans Firestore.
4. **Règles Firestore (`firestore.rules`)** :
   - Aucune modification ni relâchement de `firestore.rules` ; les champs immuables d'invitation (`hasImmutableInviteFields`) et le verrouillage tenant/rôle demeurent intacts.

---

## 6. Cartographie & Fichiers Implémentés (Rappel)

- **Créés** : `src/services/identity/UserEmailSyncAdminService.ts`, `src/services/identity/UserEmailSyncClient.ts`, `src/tests/unit/security/UserEmailChangeAndInvitationSync.test.ts`, `FINOPS_USER_EMAIL_CHANGE_INVITATION_SYNC_REPORT.md`.
- **Modifiés** : `server.ts`, `src/services/business/InvitationService.ts`, `src/services/auth/InvitationLifecycleService.ts`, `src/modules/identity/EnterpriseIdentityOrchestrator.ts`, `src/repositories/EmployeeRepository.ts`, `src/services/auth/IdentityResolver.ts`, `src/components/staff/EditEmployeeDialog.tsx`, `src/components/EmployeeTechnicalSheet.tsx`, `src/components/staff/EmployeeDirectory.tsx`, `src/components/organization/InvitationManagement.tsx`, `src/tests/unit/security/InvitationAcceptanceP0.test.ts`.
- **Outillage dev (conteneur)** : `.puppeteerrc.json` (skip download Chromium au démarrage) et `tsconfig.json` (exclusion `dist` et `api/_server.cjs` pour éviter les OOM lors de `tsc --noEmit`).

---

## 7. Limites Restantes & Actions Requises Avant Commit / Production

1. **Corriger le bloqueur P1 Scénario B (idempotence retry Custom Claims)** : dans `UserEmailSyncAdminService.ts`, dans la transaction Firestore, ne révoquer et remplacer que les invitations `PENDING`/`SENT` dont l'email diffère de `normalizedNewEmail` (conserver intacte une invitation `PENDING` déjà créée pour `normalizedNewEmail` lors d'un retry après échec Custom Claims) et ajouter l'assertion explicite dans le test 14.
2. **Corriger le bloqueur P1 Scénario A (retry après échec Firestore post-Auth)** : collecter tous les anciens emails candidats (`empData.email`, `empData.normalizedEmail`, `userData.email`, `userData.normalizedEmail`, `existingAuthUser.email`) distincts de `normalizedNewEmail` pour la recherche des invitations `PENDING` et pour `email_history`, et ajouter un test automatisé dédié Scénario A (Auth OK → Firestore `runTransaction` échoue → retry idempotent).
3. **Résoudre le bloqueur P1 Canal d'envoi & Vérification Email (Scénarios D & F)** :
   - Câbler explicitement l'envoi d'email d'invitation (via `EmailNotificationService` / Resend / SendGrid ou trigger dédié) avec statut retourné explicite (`emailDeliveryStatus`: `CREATED_ONLY` / `QUEUED` / `SENT` / `FAILED`) et reprise sans recréer l'invitation en cas d'échec d'envoi (Scénario D).
   - Ajouter le flux de vérification d'adresse email (`sendEmailVerification` côté client lors de la reconnexion ou `generateEmailVerificationLink` côté serveur) afin qu'un utilisateur mot-de-passe dont l'email a été changé puisse faire passer `emailVerified` à `true` et satisfaire `acceptInvitation()`.
4. **Durcir le Scénario E (optionnel P2)** : ajouter un test automatisé `auth/id-token-revoked` → `401 TOKEN_REVOKED`, exposer/journaliser un éventuel échec de `revokeRefreshTokens`, et évaluer le rejet en mode dégradé si `decodedToken.email !== userData.email`.
5. **Production intacte** : aucune donnée Production, aucune règle Firestore, aucun envoi réel et aucun commit/push/déploiement n'ont été effectués.
