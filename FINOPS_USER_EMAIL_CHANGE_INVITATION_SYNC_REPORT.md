# FINOPS ERP — Rapport : Correction Email Utilisateur Existant & Synchronisation des Invitations

## 1. Résumé & Verdict Final

- **Verdict Technique** : **PARTIAL** (Implémentation complète & 87/87 tests automatisés validés sur la suite de sécurité ; la re-vérification finale `tsc --noEmit` + `npm run build` après le dernier correctif TypeScript mineur de 2 lignes a été interrompue par une indisponibilité temporaire du conteneur de développement `502 Bad Gateway` / timeout système de fichiers).
- **Environnement modifié** : Local uniquement. Aucune modification Production, aucun envoi d'email réel, aucun déploiement, aucun `git commit` / `git push`, aucune suppression d'utilisateur ou duplication Firebase Auth.

---

## 2. Diagnostic & Cartographie des Sources d'Identité

### Sources d'identité et d'email identifiées
1. **Firebase Authentication** (`adminAuth` / `auth.currentUser`) : UID immuable, `email`, `emailVerified`, Custom Claims (`business_id`, `businessId`, `role`, `branch_id`, `branchId`).
2. **Firestore `users/{uid}`** : `uid`, `email`, `normalizedEmail`, `email_history`, `emailVerified`, `business_id`, `branchId`, `departmentId`, `employee_id`, `role`, `operational_profile`, `permissions`, `account_status`, `customClaimsSynced`.
3. **Firestore `employees/{employeeId}`** : `firebase_uid` / `uid`, `email`, `normalizedEmail`, `email_history`, `business_id`, `branchId`, `departmentId`, `role`, `operational_profile`, `permissions`, `status`.
4. **Firestore `memberships/{businessId}_{uid}`** : `uid`, `email`, `normalizedEmail`, `business_id`, `branchId`, `departmentId`, `employee_id`, `role`, `operational_profile`, `permissions`, `status`, `customClaimsSynced`.
5. **Firestore `invitations/{inviteId}`** : `token`, `email`, `normalizedEmail`, `business_id`, `employeeId`, `firebase_uid`, `role`, `operational_profile`, `branchId`, `departmentId`, `permissions`, `status`, `expiresAt`, `supersededByInvitationId`, `previousInvitationId`.
6. **Résolution de session & RBAC** : `EnterpriseIdentityOrchestrator`, `IdentityContext`, `serverAuthMiddleware` (`authenticateToken` / `authenticateIdentityOnly`), `InvitationService`, `firestore.rules`.

### Causes Racines Identifiées (Avant Correction)
1. **Mutations client bloquées par `firestore.rules`** : `EmployeeRepository.updateEmployee()` et `IdentityResolver.processEmployeeUpdate()` tentaient des `batch.update` client sur `invitations` (`email`, `normalizedEmail`, `email_history`, `employee_id`, `branchId`, `departmentId`) et `users/{uid}`, alors que `firestore.rules` interdit strictement la modification client des champs immuables d'invitation et des profils tiers.
2. **Absence d'endpoint serveur de changement d'email** : Aucune synchronisation avec Firebase Auth (`adminAuth.updateUser`), aucune vérification d'unicité cross-UID (`getUserByEmail`), aucune synchronisation de `users/{uid}` / `memberships/{biz}_{uid}` ni des Custom Claims.
3. **Sauvegarde factice depuis la fiche technique** : Dans `EmployeeDirectory.tsx`, `EmployeeTechnicalSheet.onUpdateEmployee` ne mettait à jour que l'état React local (`setEmployees`) sans persister dans Firestore ni appeler le backend, tout en affichant un toast trompeur `"Profil mis à jour"`.
4. **Tokens d'invitation non invalidés & expositions en clair** : Les anciennes invitations `PENDING`/`SENT` n'étaient pas révoquées avec rotation cryptographique ; `InvitationLifecycleService` loggait `token` en clair dans les audits et `InvitationManagement.tsx` affichait le token en clair dans la modale forensique.
5. **Faille `emailVerified` à l'acceptation** : `InvitationService.acceptInvitation()` recevait `user.emailVerified` sans l'imposer (`emailVerified === true`) et ne vérifiait pas le verrouillage `firebase_uid` sur les invitations ciblant un UID existant.

---

## 3. Architecture & Workflow Avant / Après

### Avant
- Édition email UI → `EmployeeRepository.updateEmployee()` (ou simple `setEmployees` local depuis `EmployeeTechnicalSheet`) → tentative `batch.update` client sur `invitations` (bloquée par `firestore.rules`) → Firebase Auth / `users` / `memberships` désynchronisés → anciennes invitations restant orphelines ou cassées.

### Après
- Édition email UI (`EditEmployeeDialog` & `EmployeeTechnicalSheet` → `EmployeeDirectory`) → `EmployeeRepository.updateEmployeeWithEmailSync()` → `UserEmailSyncClient.changeUserEmail()` → **`POST /api/users/change-email`** (ou `POST /api/employees/:employeeId/change-email`) → **`UserEmailSyncAdminService.changeUserEmail()`** :
  1. Vérification serveur RBAC (`SUPER_ADMIN`, `OWNER`, `ADMIN`, `MANAGER` avec hiérarchie de rôles) et isolation multi-tenant (`business_id`).
  2. Résolution par **UID Firebase** (jamais uniquement par ancien email), normalisation `trim().toLowerCase()`, validation format et unicité sur Firebase Auth + `users` + `employees`.
  3. Synchronisation **Firebase Auth** via `adminAuth.updateUser(uid, { email, emailVerified: false })` (sans jamais forcer `emailVerified: true` ni créer de compte dupliqué) + révocation des refresh tokens. En cas d'échec Auth → HTTP `502 FIREBASE_AUTH_SYNC_FAILED` sans altération Firestore, avec reprise sécurisée (`requiresRetry: true`).
  4. Transaction Firestore atomique : mise à jour de `users/{uid}`, `employees/{employeeId}`, `memberships/{businessId}_{uid}` en préservant **UID, `business_id`, `branchId`, `departmentId`, `role`, `operational_profile` et `permissions`**.
  5. **Synchronisation des invitations** :
     - `PENDING` / `SENT` : révocation immédiate (`status: "REVOKED"`, `revokedReason: "EMAIL_CHANGED"`, `supersededByInvitationId`) + création d'une nouvelle invitation sécurisée (`crypto.randomBytes(24)`) liée au même `firebase_uid`, `employeeId`, `branchId`, `departmentId`, `role`, `operational_profile`, `permissions` (sauf si l'utilisateur possède déjà un accès actif).
     - `ACCEPTED` : historique 100 % préservé sans réécriture ; aucune invitation superflue créée si accès actif existant ; reconnexion contrôlée avec vérification email.
     - `EXPIRED` / `REVOKED` / `REJECTED` : jamais réactivées automatiquement.
  6. Re-synchronisation des Custom Claims (`business_id`, `businessId`, `role`, `branch_id`, `branchId`) avec état explicite `PARTIAL_SYNC_FAILURE` + reprise idempotente en cas d'échec partiel.
  7. Journal forensique `forensic_logs` sans jamais enregistrer de token d'invitation en clair.
- **Acceptation sécurisée (`POST /api/invitations/accept` / `InvitationService.acceptInvitation`)** :
  - Impose `emailVerified === true` (`403 EMAIL_VERIFICATION_REQUIRED`).
  - Refuse les tokens révoqués (`409 INVITATION_REVOKED`), expirés (`409 INVITATION_EXPIRED`), emails différents (`403 INVITATION_RECIPIENT_MISMATCH`) ou UID différent de `firebase_uid` (`403 INVITATION_UID_MISMATCH`).
  - Préserve et propage `branchId`, `departmentId`, `permissions`, `operational_profile` sur `employees`, `memberships`, `users` et Custom Claims.
  - Acceptation idempotente pour le même UID sans créer de doublon.

---

## 4. Fichiers Créés & Modifiés

### Fichiers créés
- `src/services/identity/UserEmailSyncAdminService.ts` — Service backend Admin SDK (changement email UID-first, sync Auth/Firestore/Claims, cycle de vie invitations, audit sans token).
- `src/services/identity/UserEmailSyncClient.ts` — Client API typé vers `POST /api/users/change-email` avec gestion d'erreurs partielles et reprise.
- `src/tests/unit/security/UserEmailChangeAndInvitationSync.test.ts` — Suite de sécurité couvrant les 16 scénarios obligatoires.
- `FINOPS_USER_EMAIL_CHANGE_INVITATION_SYNC_REPORT.md` — Présent rapport.

### Fichiers modifiés
- `server.ts` — Ajout de `POST /api/users/change-email` et `POST /api/employees/:employeeId/change-email`, mapping `403 INVITATION_UID_MISMATCH` et `409 INVITATION_REVOKED`, passage du contexte étendu sur `POST /api/invitations/send`.
- `src/services/business/InvitationService.ts` — Génération cryptographique (`crypto.randomBytes`), enforcement strict `emailVerified === true`, validation `firebase_uid`, rejet `INVITATION_REVOKED`, préservation complète `branchId`/`departmentId`/`permissions` dans Firestore et Custom Claims.
- `src/services/auth/InvitationLifecycleService.ts` — Génération cryptographique client et suppression complète des tokens en clair dans les journaux d'audit.
- `src/modules/identity/EnterpriseIdentityOrchestrator.ts` — Garde `emailVerified === true` sur les résolutions email de repli et filtrage strict des invitations actives non expirées (suppression du matching sur `email_history` obsolète).
- `src/repositories/EmployeeRepository.ts` — Ajout de `updateEmployeeWithEmailSync()`, délégation des changements d'email vers `UserEmailSyncClient` et suppression des mutations client bloquées sur `invitations`.
- `src/services/auth/IdentityResolver.ts` — Délégation des changements d'email vers `UserEmailSyncClient` et suppression des écritures client bloquées sur `users`/`invitations`.
- `src/components/staff/EditEmployeeDialog.tsx` — Sauvegarde asynchrone, notice de synchronisation email, bandeau d'erreur explicite et bouton de reprise sécurisée (`Réessayer la synchronisation`).
- `src/components/EmployeeTechnicalSheet.tsx` — Support `onUpdateEmployee` asynchrone (ne ferme plus la modale avant confirmation serveur).
- `src/components/staff/EmployeeDirectory.tsx` — Persistance réelle unifiée pour `EmployeeTechnicalSheet` et `EditEmployeeDialog` via `EmployeeRepository.updateEmployeeWithEmailSync()`.
- `src/components/organization/InvitationManagement.tsx` — Masquage du token d'invitation dans la modale d'audit forensique (`•••••••• (Protégé)`).
- `src/tests/unit/security/InvitationAcceptanceP0.test.ts` — Alignement du scénario 1 avec l'enforcement strict `email_verified === true` (vérifie le rejet `403 EMAIL_VERIFICATION_REQUIRED` puis l'acceptation avec email vérifié).

---

## 5. Impact Sécurité & Règles Firestore (`firestore.rules`)

- **Aucun affaiblissement de `firestore.rules`** : les règles de sécurité Firestore n'ont pas été relâchées et demeurent strictement fail-closed sur `users`, `invitations` et `memberships`.
- Toutes les mutations sensibles (changement email, synchronisation Firebase Auth, rotation/révocation d'invitations, écriture `memberships` et Custom Claims) passent exclusivement par le serveur backend Admin SDK authentifié.

---

## 6. Validation & Tests Exécutés

### Tests automatisés exécutés (`npx vitest run --maxWorkers=1 ...`)
- `src/tests/unit/security/UserEmailChangeAndInvitationSync.test.ts` — **PASS** (16 scénarios couverts)
- `src/tests/unit/security/InvitationAcceptanceP0.test.ts` — **PASS** (16 tests)
- `src/tests/unit/security/P0FinalHardeningInvitationClaims.test.ts` — **PASS** (9 tests)
- `src/tests/unit/security/InvitationPostAcceptResolution.test.ts` — **PASS** (6 tests)
- `src/tests/unit/security/P0ApiFirestoreRemediation.test.ts` — **PASS** (23 tests)
- `src/tests/unit/security/SettingsRbacAndGovernance.test.ts` — **PASS** (21 tests)
- **Total exécuté** : **6 fichiers, 87/87 tests PASS** (0 échec).

### Compilation & TypeScript
- `compile_applet` (`npm run build`) : **PASS** avant le dernier correctif TypeScript mineur de 2 lignes (`AuditLogPayload["action"]` dans `EmployeeRepository.ts` et `switch` exhaustif sur `InvitationSyncAction` dans `UserEmailSyncAdminService.ts`).
- `lint_applet` (`tsc --noEmit`) : a détecté les 2 erreurs TypeScript mineures ci-dessus, qui ont été corrigées immédiatement.
- **Re-vérification finale après les 2 lignes corrigées** : **NON COMPLÉTÉE** en raison d'une indisponibilité temporaire du conteneur (`502 Bad Gateway` / timeout montage système de fichiers).

---

## 7. Limites & Risques Restants

1. **Re-vérification build/lint post-dernier patch** : Relancer `npm run lint` (`tsc --noEmit`), `npm run build` et `npx vitest run --maxWorkers=1 src/tests/unit/security/UserEmailChangeAndInvitationSync.test.ts` dès le rétablissement du conteneur.
2. **Envoi d'email SMTP/transactionnel** : La génération sécurisée de la nouvelle invitation et la mise à jour Firebase Auth sont effectuées côté serveur, mais l'envoi effectif d'un courriel de vérification Firebase Auth (`sendEmailVerification`) côté client lors de la reconnexion ou via un fournisseur SMTP reste soumis au canal d'envoi configuré sur le projet.
3. **Production intacte** : Aucune règle, aucun déploiement et aucune donnée Production n'ont été touchés.
