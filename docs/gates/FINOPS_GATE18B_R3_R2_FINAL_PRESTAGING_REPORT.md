# FINOPS ERP — GATE 18B-R3-R2 : VALIDATION FINALE PRÉ-STAGING (STRICT READ-ONLY)

**Date :** 17 décembre 2026  
**Mode :** `STRICT READ-ONLY — NO MODIFICATION — NO STAGING — NO COMMIT — NO PUSH — NO DEPLOYMENT`  
**Repository :** `C:/Users/yjanvier/Documents/finopsht/finopsht`  
**Branche :** `main`  
**Baseline Git :** `259f4df1b3e03bd56193ae4fb7d731d1074838f4` (`HEAD == origin/main`)

---

## VERDICT FINAL : `PASS`

`READY FOR EXPLICIT AUTHORIZATION — SELECTIVE STAGING AND LOCAL COMMIT`

---

## 1. INTÉGRITÉ GIT — `PASS`

| Contrôle | Valeur vérifiée directement | Statut |
|---|---|---|
| Dépôt (`git rev-parse --show-toplevel`) | `C:/Users/yjanvier/Documents/finopsht/finopsht` | PASS |
| Branche active | `main` | PASS |
| `HEAD` local | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` | PASS |
| `origin/main` | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` (`HEAD == origin/main`) | PASS |
| Index staged (`git diff --cached --name-only`) | Vide (0 fichier) | PASS |
| `git diff --check` | Exit `0` | PASS |

### Inventaire exact des 13 fichiers attendus

- **11 fichiers suivis modifiés (`git diff --name-status`) :**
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
- **2 nouveaux fichiers de tests non suivis (`git ls-files --others --exclude-standard src/`) :**
  12. `src/tests/unit/security/Gate18BNotificationsEmulator.test.ts`
  13. `src/tests/unit/security/Gate18BNotificationsUnit.test.ts`
- **Rapports Markdown hors périmètre :** non inclus, non stagés, intacts à la racine.

---

## 2. VÉRIFICATION CIBLÉE DU DIFF RÉEL R3 — `PASS`

Inspection directe via `git diff -- firestore.rules firestore.indexes.json src/hooks/useNotifications.ts` et lecture de `src/tests/unit/security/Gate18BNotificationsEmulator.test.ts` :

1. **`firestore.rules`** :
   - **Cohérence des cibles & alias `snake_case` (`L2504-2520`) :** `hasConsistentNotificationTargets(data)` impose `('targetUserId' in data) && ('target_user_id' in data) && targetUidSnake == targetUid`, cohérence `targetRoles`/`target_roles`, et interdit `isBroadcast == true` si `targetUid != '' || targetUidSnake != ''`.
   - **Fail-closed sur documents contradictoires ou sans `target_user_id` (`L2522-2547`) :** `isNotificationBroadcastDoc(data)` et `isRoleTarget` vérifient par accès direct `data.targetUserId == '' && data.target_user_id == ''`. Un document historique sans `target_user_id` ou avec `target_user_id` contradictoire échoue en lecture et est exclu des requêtes `list`.
   - **Restriction `allow create` (`L2579-2583`) :** aucun élargissement — strictement limité à `isSuperAdmin() || isTenantAdminOrManager(getBusinessId(request.resource.data))` avec `isValidNotificationCreate(request.resource.data)`.
   - **`user_preferences/{userId}` (`L893-909`) :** isolation propriétaire préservée (`request.auth.uid == userId || isSuperAdmin()`, `delete` réservé à `isSuperAdmin()`), plafond serveur `isValidUserPreferencesPayload(request.resource.data)` imposant `readNotificationIds is list && readNotificationIds.size() <= 500` lorsque présent.
2. **`src/hooks/useNotifications.ts` (`L112-165`)** :
   - `personalFilters` : `businessId == currentBusinessId`, `targetUserId == currentUserId`, tri `createdAt desc`.
   - `roleFilters` : `businessId == currentBusinessId`, `targetUserId == ""`, `target_user_id == ""`, `targetRoles array-contains currentRole`, tri `createdAt desc`.
   - `broadcastFilters` : `businessId == currentBusinessId`, `targetUserId == ""`, `target_user_id == ""`, `isBroadcast == true`, tri `createdAt desc`.
3. **`firestore.indexes.json` (`L315-345`)** :
   - Correspondance exacte 1:1 des 3 nouveaux index composites avec les 3 requêtes et leurs tris `createdAt DESCENDING` (aucun doublon, aucun index historique modifié).
4. **`src/tests/unit/security/Gate18BNotificationsEmulator.test.ts` (`L327-565`)** :
   - Test #5 : `getDocs()` réel sur les 3 flux (`personalFilters`, `roleFilters`, `broadcastFilters` + `orderBy("createdAt", "desc")`) pour `EMPLOYEE`, `AUDITOR`, `MANAGER`, `OWNER` + rejets cross-user, cross-role et cross-tenant.
   - Test #6 : rejet des créations contradictoires, rejet `getDoc` et rejet `getDocs` sans `target_user_id == ""`, preuve de non-fuite de `legacy_malformed_priv` sur les requêtes réelles.
   - Test #7 : validation du plafond serveur `readNotificationIds` (absent autorisé, 500 autorisé, 501 refusé, non-list refusé, écriture cross-user refusée).

---

## 3. VÉRIFICATION DES VALIDATIONS

Aucun fichier du changeset n'a été modifié depuis la fin de Gate 18B-R3. Les validations consignées dans `FINOPS_GATE18B_R3_REMEDIATION_REPORT.md` (exécutées en R3, non relancées en R3-R2) restent valides sur l'état exact courant :

- **Firestore Emulator (OpenJDK 21)** (`Gate18BNotificationsEmulator.test.ts` + `Gate12FirestoreRulesEmulator.test.ts`) : **9/9 PASS** (`exit 0`, exécuté en R3).
- **Tests unitaires Notifications & RBAC** (`Gate18BNotificationsUnit.test.ts`, `NotificationRepository.test.ts`, `Gate17D2FRRemediation.test.ts`, `Gate17D2CR2EmployeeOwnPayroll.test.ts`) : **37/37 PASS** (`exit 0`, exécuté en R3).
- **`npx tsc --noEmit`** : **PASS** (`exit 0`, exécuté en R3).
- **`npm run build`** : **PASS** (`exit 0`, exécuté en R3).
- **`git diff --check`** : **PASS** (`exit 0`, re-vérifié en R3-R2).

---

## 4. CONCLUSION

**Verdict : `PASS`**

`READY FOR EXPLICIT AUTHORIZATION — SELECTIVE STAGING AND LOCAL COMMIT`

**STOP — Aucun staging, commit, push ni déploiement n'a été effectué. En attente de votre autorisation explicite.**
