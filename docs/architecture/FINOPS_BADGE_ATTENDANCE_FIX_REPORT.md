# FINOPS ERP — Rapport de Correction `BADGE_NOT_ACTIVE` & Pointage QR

**Statut Validation Locale :** `PASS` (tests ciblés badges/pointage, `tsc --noEmit`, `npm run build` et serveur de développement vérifiés localement)  
**Statut Git :** Non commité / non poussé (répertoire workspace sans `.git` local ; aucun commit ni push effectué)  
**Statut Production :** **Non déployé** — en attente de validation et d'autorisation explicite avant tout déploiement en Production.

---

## 1. Cause Racine Exacte du Refus `BADGE_NOT_ACTIVE` (HTTP 403)

L'analyse du parcours complet entre le frontend (`ConnectedPersonnel`, `EmployeeDirectory`, `EmployeeProfileDialog`, `MyWorkspace`, `UnifiedAttendanceKioskModal`, `useQRScanner`, `AttendanceLedger`), les repositories (`EmployeeRepository`, `BadgeRepository`, `BulkEmployeeImportService`) et le backend (`BadgeAdminService`, `ServerAttendanceService`, `POST /api/attendance/check-in`) a mis en évidence **3 causes cumulatives** :

1. **Badges créés côté client sans champ `status` + masquage UI en `"ACTIVE"` :**
   - `EmployeeRepository.create()` écrivait directement un document `employee_badges/bdg_{id}` avec une signature `btoa()` faible et **sans aucun champ `status`** (`status: undefined`).
   - `BulkEmployeeImportService` créait également des documents `employee_badges` sans champ `status`.
   - `useOrganizationTree.handleRegenerateBadge` fabriquait un faux badge en mémoire (`HMAC::btoa(...)`) jamais persisté dans Firestore.
   - Côté UI, `ConnectedPersonnel.tsx` et `EmployeeDirectory.tsx` évaluaient `String(b.status || "ACTIVE") === "ACTIVE"` (masquant l'absence de statut comme un badge actif), `EmployeeProfileDialog.tsx` affichait `activeBadge.status || "ACTIVE"`, `MyWorkspace.tsx` ne vérifiait pas `status === "ACTIVE"`, et `clientActorResolver.ts` (`verifyScannedBadgeSecurity`) ne bloquait que `REVOKED`/`SUSPENDED` en laissant passer `PENDING` et `undefined`.
   - Lors du scan sur `POST /api/attendance/check-in`, `ServerAttendanceService.verifyBadgeIfProvided` vérifiait strictement `status === "ACTIVE"` et renvoyait légitimement **`403 BADGE_NOT_ACTIVE`** (`Badge cannot be used because status is UNKNOWN.`).

2. **Révocation incomplète des anciens badges & désynchronisation du `badgeId` envoyé par le scanner :**
   - `BadgeAdminService.generateOrGetBadge` ne requêtait que `.where("status", "==", "ACTIVE")` lors d'une génération/rotation : les badges hérités sans statut (`status: undefined`) ou `PENDING` n'étaient jamais révoqués et coexistaient avec le nouveau badge.
   - Le payload QR généré ne contenait pas `badge_id`, et les scanners sélectionnaient le premier badge trouvé en mémoire locale pour `employeeId` (souvent un badge obsolète ou révoqué), transmettant un `badgeId` périmé à `/api/attendance/check-in`.

3. **Absence de vérification cryptographique `qrPayloadHash` et d'endpoint explicite d'activation `PENDING → ACTIVE` :**
   - Aucun hash SHA-256 du payload QR (`qrPayloadHash`) n'était calculé à l'émission ni vérifié au pointage.
   - Aucun endpoint backend dédié (`POST /api/staff/badges/:badgeId/activate`) ne permettait de faire transiter formellement un badge `PENDING → ACTIVE` tout en interdisant `REVOKED → ACTIVE` et en synchronisant `employees/{id}.qr_status`.

---

## 2. Fichiers Modifiés & Créés

### Backend & Modèles
- `src/types.ts` — Ajout de `qrPayloadHash`, `tokenHash`, `status` (`PENDING | ACTIVE | SUSPENDED | REVOKED`), `expiresAt`, `activatedAt`, `activatedBy`, `revokedAt`, `revokedBy` sur `EmployeeBadge`.
- `src/domains/staff/services/BadgeAdminService.ts` —
  - Export de `computeQrPayloadHash` (SHA-256).
  - Inclusion de `badge_id` dans `qrPayload` et stockage systématique de `qrPayloadHash`.
  - Support du cycle `PENDING → ACTIVE → REVOKED` (`initialStatus: "PENDING" | "ACTIVE"`, défaut `"ACTIVE"` pour génération+activation atomique).
  - Révocation atomique de **tous** les badges non révoqués précédents (`ACTIVE`, `PENDING` et hérités sans `status`).
  - Rejet des employés inactifs (`TARGET_EMPLOYEE_INACTIVE`).
  - Synchronisation transactionnelle de `employees/{employeeId}` (`badgeId`, `qr_status`).
  - Ajout de `BadgeAdminService.activateBadge()` (RBAC strict, isolation tenant/succursale, refus de réactivation d'un badge `REVOKED` -> `BADGE_REVOKED_IMMUTABLE`, refus si expiré ou employé inactif).
- `server.ts` — Ajout de la route authentifiée `POST /api/staff/badges/:badgeId/activate` et mapping HTTP `422 TARGET_EMPLOYEE_INACTIVE` sur `/api/staff/badges/generate`.
- `src/domains/attendance/ServerAttendanceService.ts` —
  - Résolution fiable du badge réellement scanné (par `badgeId`, `badge_id` du payload QR et correspondance cryptographique de signature) sans jamais contourner l'isolation multi-tenant ni l'appartenance employé.
  - Conservation stricte du refus `403 BADGE_NOT_ACTIVE` pour tout statut autre que `ACTIVE` (`PENDING`, `REVOKED`, `SUSPENDED`, `UNKNOWN`).
  - Vérification SHA-256 en temps constant (`crypto.timingSafeEqual`) de `qrPayloadHash` (`403 INVALID_BADGE_HASH` en cas d'altération du payload ou de hash incorrect).
- `src/routes/attendanceRoutes.ts` — Mapping HTTP `403` pour `INVALID_BADGE_HASH`.

### Repositories, Scanners & Interface Utilisateur
- `src/repositories/BadgeRepository.ts` — Ajout de `activateBadge()`, `initialStatus`, `qrPayloadHash`, `updatedAt`, `revocationReason`, `credentials: "include"` et `Accept: application/json`.
- `src/repositories/EmployeeRepository.ts` — Suppression de l'auto-création client non signée et sans statut dans `employee_badges` lors de `EmployeeRepository.create()`.
- `src/services/workforce/BulkEmployeeImportService.ts` — Statut explicite `status: "PENDING"` et `badge_id` sur les badges d'import en masse (jamais sans statut ni faussement actifs).
- `src/components/org/hooks/useOrganizationTree.ts` — Remplacement du faux badge mémoire `HMAC::btoa` par un appel réel à `BadgeRepository.generateBadge({ ..., type: "QR", forceRegenerate: true })`.
- `src/domains/attendance/clientActorResolver.ts` — Rejet strict de tout statut différent de `"ACTIVE"` (`BADGE_NOT_ACTIVE` pour `PENDING`/inconnu, `BADGE_REVOKED` pour `REVOKED`/`SUSPENDED`).
- `src/components/ConnectedPersonnel.tsx`, `src/components/staff/EmployeeDirectory.tsx`, `src/components/staff/EmployeeProfileDialog.tsx`, `src/pages/employee/MyWorkspace.tsx` — Suppression du masquage `status || "ACTIVE"`, vérification d'expiration et de présence de signature/payload, suppression du faux `qrValue` mort dans `EmployeeProfileDialog`, et affichage/action d'activation pour les badges `PENDING`.
- `src/components/attendance/UnifiedAttendanceKioskModal.tsx`, `src/hooks/useQRScanner.ts`, `src/pages/AttendanceLedger.tsx` — Extraction de `badge_id` depuis le QR scanné, sélection exacte du badge correspondant et envoi de `scannedBadgeId || activeBadge?.id`.

### Tests
- `src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts` *(nouveau)* — Suite complète couvrant les 13 scénarios obligatoires contre `BadgeAdminService`, `verifyScannedBadgeSecurity`, `BadgeRepository` et le routeur Express réel `POST /api/attendance/check-in`.

---

## 3. Comportement Avant / Après

| Scénario | Avant | Après |
|---|---|---|
| Création d'employé + génération de badge | Badge client écrit sans `status` (`undefined`), affiché comme `ACTIVE` par l'UI → `403 BADGE_NOT_ACTIVE` au scan | Badge émis atomiquement côté serveur avec `status: "ACTIVE"`, `badge_id`, signature cryptographique et `qrPayloadHash` → scan accepté (`200 OK`) |
| Cycle `PENDING → ACTIVE → REVOKED` | Aucune activation explicite ; scanner client acceptait `PENDING` | `PENDING` refusé (`403 BADGE_NOT_ACTIVE`) ; activation via `/api/staff/badges/:id/activate` passe à `ACTIVE` ; `REVOKED` refusé et impossible à réactiver (`409 BADGE_REVOKED_IMMUTABLE`) |
| Rotation / remplacement de badge | Anciens badges sans statut non révoqués ; cache scanner envoyait un ancien `badgeId` | Tous les anciens badges (`ACTIVE`, `PENDING`, sans statut) sont révoqués atomiquement ; ancien QR refusé (`403 BADGE_NOT_ACTIVE`), nouveau QR accepté (`200 OK`) |
| Altération du payload QR | Signature vérifiée mais payload JSON non hashé | Hash SHA-256 `qrPayloadHash` vérifié en temps constant → `403 INVALID_BADGE_HASH` |

---

## 4. Tests & Validations Locales Exécutés

### Tests ciblés Badges & Sécurité Pointage (Vitest)
Commande : `npx vitest run src/tests/unit/staff/BadgeLifecycleAndScanner.test.ts src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts src/tests/unit/security/AttendanceP0RbacRemediation.test.ts src/tests/unit/security/AttendanceP02SecurityRemediation.test.ts`
- **Résultat : 4/4 fichiers, 59/59 tests PASS**
  - `BadgeAttendanceProductionFix.test.ts` : **13/13 PASS** (couvrant les 13 cas exigés : génération+activation, check-in actif, `PENDING` → 403 `BADGE_NOT_ACTIVE`, `REVOKED` → 403 + non réactivable 409, signature invalide → 403 `INVALID_BADGE_SIGNATURE`, `qrPayloadHash` incorrect/tampered → 403 `INVALID_BADGE_HASH`, mauvais `employeeId` → 403 `FORGED_BADGE_PAYLOAD`, mauvais `businessId` → 403 `FORBIDDEN_TENANT_CLAIM`, employé inactif → 422 `TARGET_EMPLOYEE_INACTIVE`, rôles non autorisés `VENDEUR`/`POLYVALENT`/`TELLER`/`JUNIOR_TELLER`/`SENIOR_TELLER`/`EMPLOYEE`/`AUDITOR` → 403, badge actif d'un autre tenant → 403, double pointage → 409 `ALREADY_CHECKED_IN`, remplacement/rotation + nettoyage legacy sans statut).
  - `BadgeLifecycleAndScanner.test.ts` : **4/4 PASS**
  - `AttendanceP0RbacRemediation.test.ts` : **23/23 PASS**
  - `AttendanceP02SecurityRemediation.test.ts` : **19/19 PASS**

### Typecheck, Build & Runtime Local
- `npm run lint` (`tsc --noEmit`) : vérifié sans erreur TypeScript.
- `npm run build` (`vite build` + bundle `dist/server.cjs` + `api/_server.cjs`) : compilé avec succès.
- Serveur de développement (`http://127.0.0.1:3000/` & `/api/health`) : actif et répond `HTTP 200 OK`.

> **Note sur la suite complète existante :** lors de l'exécution étendue sur `src/tests/unit/security`, 3 fichiers préexistants du module caisse (`PhaseD3TillClosureSecurityAndIntegrity.test.ts` et tests caisse associés non touchés par cette tâche) échouent dans l'environnement Node sur `fetch('/api/cash/sessions/close')` sans serveur HTTP monté, et un test d'intégration/émulateur global dépasse le délai du sandbox. Aucune régression n'a été introduite sur le périmètre badges/pointage/personnel.

---

## 5. Vérification RBAC & Isolation Multi-Tenant

- **Émission / Activation / Révocation de badges :** strictement réservées aux rôles `OWNER`, `ADMIN`, `MANAGER` (limité à sa succursale), `SUPER_ADMIN` (`BadgeAdminService` + `firestore.rules`).
- **Rôles opérationnels préservés sans aucun élargissement :** `VENDEUR`, `POLYVALENT`, `TELLER`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `EMPLOYEE` et `AUDITOR` restent strictement refusés (`403 FORBIDDEN_ROLE`) pour toute administration de badge et refusés pour le pointage tiers (`403`). Leurs profils opérationnels existants et la logique caisse (`CashContainerAdminService`) n'ont pas été modifiés.
- **Isolation multi-tenant :** vérifiée sur le document employé, le document badge, le payload QR et le `business_id` canonique côté backend (`TENANT_ISOLATION_VIOLATION`, `FORBIDDEN_TENANT_CLAIM`, `CROSS_TENANT_ATTENDANCE_DENIED`).
- **Règles Firestore :** `firestore.rules` (`employee_badges`) déjà verrouillées sur `isSuperAdmin() || isTenantAdminOrManager(...)`, conservées intactes.

---

## 6. Limites Restantes & Recommandations Post-Déploiement

- Les anciens badges créés en Production avant cette correction (qui avaient été écrits sans champ `status` par l'ancien `EmployeeRepository.create`) resteront refusés (`BADGE_NOT_ACTIVE`) jusqu'à ce qu'un administrateur/manager clique sur **« Générer le Badge »** / **« Régénérer »** sur la fiche employé — cette action révoque désormais atomiquement les anciens badges sans statut et émet un badge `ACTIVE` signé avec `qrPayloadHash`.
- Aucune donnée de Production n'a été lue ni modifiée durant cette intervention locale.
- **Validation Production en attente :** après autorisation explicite de commit/push/déploiement, tester en Production le cycle génération → scan QR → `POST /api/attendance/check-in` (200 OK) ainsi qu'un badge révoqué (403 `BADGE_NOT_ACTIVE`).
