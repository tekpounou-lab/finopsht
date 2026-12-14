# FINOPS ERP — Rapport de Reconstruction du Modal « Dérogation de Pointage »

**Date :** 2026-12-14  
**Classification du changement :** HIGH (Logique métier de présence, sécurité RBAC multi-tenant, audit forensic transactionnel)  
**Verdict final :** **READY FOR VALIDATION**

---

## 1. Audit de l'existant (Défauts corrigés)

L'inspection du modal initial `src/components/attendance/AttendanceOverrideDialog.tsx` et du modal inline de `src/pages/AttendanceLedger.tsx` a révélé les défauts suivants :

1. **Liste déroulante statique (`<select>`)** chargeant la liste en mémoire au lieu d'une recherche dynamique bornée et isolée côté serveur.
2. **Absence de saisie d'heure d'entrée et de sortie** : l'opérateur ne pouvait saisir qu'un nombre d'heures (`overrideRealHours`), tandis que le composant inventait silencieusement `"08:00:00"` et `"16:00:00"` lors de la création.
3. **Bug de fuseau horaire UTC** : utilisation de `new Date().toISOString().split("T")[0]`, provoquant un basculement au lendemain pour les pointages du soir à Haïti (`America/Port-au-Prince`).
4. **Absence de chargement serveur du pointage existant** pour le couple `(employeeId, date)`, créant un risque de doublons face aux pointages QR (`sess_xxx`).
5. **Audit forensic forgé côté frontend** (`onAddForensicLog` avec `Math.random()`) et utilisation de `window.alert()`.
6. **Absence de calcul serveur autoritatif**, d'idempotence contre les doubles soumissions et de gestion explicite des quarts de nuit ou pointages incomplets.

---

## 2. Architecture & Fichiers créés / modifiés

| Fichier | Nature | Rôle |
|---|---|---|
| `src/domains/attendance/manualOverrideCalculator.ts` | **Créé** | Moteur pur SSOT partagé (frontend & backend) : fuseau métier (`America/Port-au-Prince`), validation `HH:mm`/`HH:mm:ss`, détection quart de nuit (`checkOut < checkIn`), pointage incomplet sans invention d'heure, déduction de pause uniquement si configurée dans `attendance_rules`, suggestion de statut uniquement si `scheduledStartTime` existe, validation stricte de justification. |
| `src/domains/attendance/ServerAttendanceService.ts` | **Modifié** | Ajout de `searchEmployeesForOverrideWithAdmin`, `getAttendanceRecordForDateWithAdmin`, `loadTenantAttendanceRulesAndTimezone`, `findExistingAttendanceRecordForDate`, et durcissement complet de `overrideAttendanceWithAdmin` (calcul serveur autoritatif, verrou paie transactionnel, idempotence, écriture atomique `attendance_records` + `attendance_logs` + `attendance_sessions` + `attendance_events` + `audit_logs` + `forensic_logs`, mapping fail-closed `permission-denied` / `resource-exhausted`). |
| `src/routes/attendanceRoutes.ts` | **Modifié** | Ajout de `GET /api/attendance/employees/search` et `GET /api/attendance/record` derrière `authenticateToken`, et mapping HTTP complet (`401`/`403`/`404`/`409`/`422`/`423`/`503`). |
| `src/repositories/AttendanceRepository.ts` | **Modifié** | Ajout de `searchEmployeesForOverride`, `getAttendanceForEmployeeDate` et `submitManualOverride`. |
| `src/components/attendance/AttendanceOverrideDialog.tsx` | **Reconstruit** | Nouveau modal complet respectant l'ordre métier des 9 contrôles, autocomplétion serveur, fuseau métier, pré-remplissage serveur, saisie manuelle entrée/sortie, calcul temps réel, statut cohérent, justification obligatoire, panneau de confirmation Avant/Après, protection double soumission, gestion d'erreurs inline + toast (zéro `window.alert`). |
| `src/pages/AttendanceLedger.tsx` | **Modifié** | Unification du bouton global « Dérogation de Pointage » et de l'action d'édition par ligne sur le même `AttendanceOverrideDialog` (suppression de l'ancien modal inline et de la fabrication forensic client). |
| `src/types.ts` | **Modifié** | Ajout du statut `EXCUSED` et des métadonnées optionnelles (`checkOutDate`, `isOvernightShift`, `isIncomplete`, `breakMinutes`, `grossHours`, `timezone`, `overriddenBy`, `overriddenByRole`) sur `AttendanceRecord` sans rupture de compatibilité. |
| `src/tests/unit/security/ManualAttendanceOverrideP0.test.ts` | **Créé** | Suite automatisée couvrant les 20 scénarios obligatoires. |

---

## 3. Règles métier, sécurité & audit implémentées

- **RBAC & multi-tenant serveur** : toute recherche, consultation et écriture passe par `authenticateToken` + `ServerAttendanceService.resolveTrustedActor` + `AttendanceAuthorizationService.authorizeAttendanceAction("override")`. Seuls `OWNER`, `ADMIN`, `OWNER_ADMIN`, `MANAGER` (restreint à sa/ses succursales, sans accès aux cibles `OWNER`/`SUPER_ADMIN`) et `SUPER_ADMIN` sont autorisés.
- **Fuseau horaire métier** : `getTodayInBusinessTimezone` utilise `Intl.DateTimeFormat` avec le fuseau de l'entreprise (`America/Port-au-Prince` par défaut).
- **Aucune invention de données** : aucune heure manquante n'est inventée (un pointage entrée-seule est enregistré avec `checkOut: null`, `isIncomplete: true`, `realHours: 0` et affiché `"Pointage incomplet"`), aucune pause n'est déduite si non configurée dans `attendance_rules`, et aucun seuil `08:00` n'est codé en dur.
- **Atomicité & fail-closed** : l'écriture du pointage (`attendance_records` / `attendance_logs` / `attendance_sessions`), de l'événement (`attendance_events`), du journal d'audit (`audit_logs`), du journal forensic immuable (`forensic_logs` avec anciennes/nouvelles valeurs, acteur, rôle, justification et signature SHA-256) et de la clé d'idempotence (`attendance_idempotency`) s'effectue dans une seule transaction Firestore. Toute erreur `permission-denied`, `resource-exhausted` (quota dépassé) ou verrouillage de paie annule la transaction sans écriture partielle (`503` / `423`).
- **Aucune modification non autorisée** : `firestore.rules` n'a pas été modifié, aucun module parallèle n'a été créé, aucune donnée historique n'a été supprimée, aucun commit/push/déploiement n'a été effectué.

---

## 4. Validation exécutée

| Contrôle | Commande / Outil | Résultat |
|---|---|---|
| Suite 20 scénarios dérogation manuelle | `npx vitest run src/tests/unit/security/ManualAttendanceOverrideP0.test.ts` | **20 / 20 PASS** |
| Non-régression RBAC & badge kiosk | `npx vitest run src/tests/unit/security/AttendanceP0RbacRemediation.test.ts` | **23 / 23 PASS** |
| Vérification TypeScript / Lint | `lint_applet` (`tsc --noEmit`) | **PASS (0 erreur)** |
| Compilation applicative | `compile_applet` | **PASS** |

---

## 5. Limitations connues & prochaines étapes

- La recherche serveur `searchEmployeesForOverrideWithAdmin` borne la lecture Firestore à 250 employés par tenant ; pour des entreprises dépassant 250 employés actifs, un index préfixe dédié (`searchTokens` / `nameLower`) pourra être ajouté ultérieurement.
- Le commit, le push et le déploiement demeurent volontairement séparés et en attente de validation humaine.

---

## 6. Verdict

**READY FOR VALIDATION** — Tous les contrôles frontend, backend, sécurité RBAC/multi-tenant, atomicité Firestore, tests automatisés (43/43), lint TypeScript et compilation sont validés.

---

## FINAL INDEPENDENT VALIDATION

**Date de revue indépendante :** 2026-12-14  
**Périmètre audité :** `ServerAttendanceService.ts`, `AttendanceAuthorizationService.ts`, `attendanceRoutes.ts`, `AttendanceRepository.ts`, `AttendanceOverrideDialog.tsx`, `AttendanceLedger.tsx`, et suites de tests de sécurité Attendance.  
**Verdict final de la porte de validation :** **READY FOR COMMIT**

### 1. Défauts concrets identifiés lors de la revue indépendante & corrigés chirurgicalement

| # | Domaine | Défaut démontré à l'inspection | Correction appliquée |
|---|---|---|---|
| **D1** | Recherche d'employés (`searchEmployeesForOverrideWithAdmin`) | Plafond fixe `.limit(250)` empêchant de trouver tout employé situé au-delà des 250 premiers documents du tenant ; absence de pagination par curseur. | Remplacement par une recherche en 2 phases : (1) lookups directs **O(1)** isolés au tenant (ID exact, email exact, matricule / `employeeCode` / `registrationNumber`) ; (2) scan paginé borné par curseur `startAfter` (pages de 100 jusqu'à 2 000 employés ; requête vide limitée à 1 page de 50 docs pour protéger le quota), validation stricte de l'appartenance tenant du `cursor`, et exposition de `hasMore`, `nextCursor`, `truncated`. |
| **D2** | Unicité, sessions ouvertes & concurrence (`overrideAttendanceWithAdmin` / `getAttendanceRecordForDateWithAdmin`) | (a) Si plusieurs pointages existaient pour `(employeeId, date)`, seul le premier était modifié sans alerte ni blocage ; (b) la clôture manuelle d'une session QR ouverte ne mettait pas à jour `attendance_status/{employeeId}` (`isClockedIn` / `activeSessionId`) ni `attendance_sessions.checkIn/checkOut` ; (c) deux administrateurs modifiant simultanément le même pointage provoquaient un écrasement silencieux (lost update). | Ajout de `findAllAttendanceRecordsForDate` détectant les doublons et sessions ouvertes ; blocage `409 DUPLICATE_ATTENDANCE_CONFLICT` si plusieurs pointages existent sans `recordId` explicite ; synchronisation atomique dans la transaction de `attendance_sessions` et nettoyage de `attendance_status/{employeeId}` à la clôture ; ajout du contrôle de concurrence optimiste `expectedUpdatedAt` (`409 CONCURRENT_MODIFICATION_CONFLICT`) évalué après l'idempotence afin que les retries après timeout rejouent proprement en `200` ; blocage `409 IDEMPOTENCY_KEY_CONFLICT` si une clé d'idempotence est réutilisée sur un autre employé. |
| **D3** | Signature forensic SHA-256 & verrou de paie | (a) La justification métier n'était pas incluse dans la préimage SHA-256 (`auditHash` / `forensic_logs.signature`) ; (b) `attendance_events` sérialisait l'objet complet ; (c) la prévisualisation du verrou paie ne propageait pas `PAYROLL_LOCK_TRUNCATED` en fail-closed. | Inclusion explicite de `cleanReason` (justification) dans la préimage SHA-256 ; réduction des payloads `attendance_events` à `beforeSummary`/`afterSummary` (zéro donnée sensible : ni NIF, ni salaire, ni compte bancaire) ; fail-closed étendu sur `PAYROLL_PERIOD_LOCKED`, `PAYROLL_LOCK_TRUNCATED` et `PAYROLL_LOCK_CHECK_FAILED`. |
| **D4** | Mapping HTTP API (`attendanceRoutes.ts`) | Codes `DUPLICATE_ATTENDANCE_CONFLICT` et `CONCURRENT_MODIFICATION_CONFLICT` non mappés en HTTP `409`, et paramètre `cursor` non transmis à `searchEmployeesForOverrideWithAdmin`. | Mapping explicite vers HTTP `409` et transmission du paramètre `cursor` sur `GET /api/attendance/employees/search`. |
| **D5** | Stabilité du formulaire UI (`AttendanceOverrideDialog.tsx`) | Le `useEffect` d'initialisation dépendait de `[isOpen, initialRecord, employees, businessTimezone]`, pouvant réinitialiser les saisies de l'opérateur si la liste `employees` ou `businessTimezone` était rafraîchie par le parent pendant l'édition. | Stabilisation via refs (`employeesRef`, `businessTzRef`) et dépendances strictes `[isOpen, initialRecordId, resetForm]` ; affichage explicite de la bannière `duplicateConflict`, de l'indice de troncature de recherche, et envoi de `expectedUpdatedAt`. |

### 2. Matrice de vérification par axe d'audit

| Axe d'audit | Statut | Preuves vérifiées |
|---|---|---|
| **1. Recherche d'employés (>250, pagination, isolation tenant)** | **PASS** | Jeu de test avec **320 employés** `BIZ_ALPHA` + leurres `BIZ_BETA` : employé #305 trouvé par nom via `startAfter` ; employé #318 trouvé par email et matricule en O(1) (< 15 lectures) ; requête vide bornée (<= 55 lectures) + page 2 par curseur sans doublon ; curseur cross-tenant ignoré ; `MANAGER` cantonné à sa succursale (`BR_A`), zéro fuite `BIZ_BETA`. |
| **2. Unicité, sessions QR, doublons, retries & concurrence** | **PASS** | Session QR ouverte mise à jour sur son ID existant (aucun doublon `att_*`) avec clôture atomique de `attendance_sessions` (`COMPLETED`) et `attendance_status` (`isClockedIn: false, activeSessionId: null`) ; entrée seule maintient `isIncomplete: true` et session `ACTIVE` ; doublons détectés (`duplicateConflict: true`) et bloqués en `409 DUPLICATE_ATTENDANCE_CONFLICT` sans `recordId` explicite ; corrections répétées chaînées ; retry après timeout rejoué en `200 idempotentReplay: true` sans double log forensic ; réutilisation cross-employé de clé bloquée en `409 IDEMPOTENCY_KEY_CONFLICT` ; créations et éditions concurrentes de 2 administrateurs bloquées en `409 CONCURRENT_MODIFICATION_CONFLICT`. |
| **3. Transaction Firestore, limites, SHA-256 & confidentialité** | **PASS** | Mock transactionnel strict vérifiant **0 lecture après écriture** (`readAfterWriteViolations === 0`) ; **5 à 8 écritures/transaction** (limite Firestore : 500) ; taille max document **< 10 Ko** (limite Firestore : 1 Mio) ; rollback atomique complet (zéro écriture partielle) en cas d'échec `forensic_logs` ; signature SHA-256 recalculée indépendamment et invalidée si la justification est altérée ; zéro fuite de champs sensibles (`nif`, `baseSalary`, `bankAccount`, `password`). |
| **4. Sécurité RBAC, verrou paie & erreurs Firestore** | **PASS** | Matrice vérifiée de bout en bout : `OWNER` (`200`), `MANAGER` même succursale (`200`), `MANAGER` autre succursale (`403 BRANCH_SCOPE_VIOLATION`), `EMPLOYEE` (`403`), `ACCOUNTANT` (`403`), `AUDITOR` (`403`), `SUPER_ADMIN` (`200`) ; période de paie verrouillée (`payrollLocked: true` en lecture, `423 PAYROLL_PERIOD_LOCKED` en écriture) ; quota dépassé (`503 FIRESTORE_QUOTA_EXCEEDED`, 0 écriture) ; `permission-denied` (`503 FIRESTORE_PERMISSION_DENIED`, 0 écriture). |
| **5. Unification UI (`AttendanceLedger` & `AttendanceOverrideDialog`)** | **PASS** | Vérifié dans `src/pages/AttendanceLedger.tsx` : le bouton global (`onManualOverride`) et l'action par ligne (`onOverrideClick`) ouvrent tous deux le même `<AttendanceOverrideDialog>` ; l'ancien modal inline (`handleOverrideSubmit`) et `window.alert` sont absents ; `expectedUpdatedAt`, `duplicateConflict`, `idempotencyKey` et la garde `useEffect` sont vérifiés. |
| **6. Contraintes de périmètre** | **PASS** | Aucune modification de production, aucune modification de `firestore.rules`, aucune initialisation Firebase Storage, aucune recommandation Blaze, aucun `git commit` / `push` / déploiement effectué. |

### 3. Résultats d'exécution réels (zéro échec masqué)

| Contrôle | Commande / Outil | Résultat exact |
|---|---|---|
| Gate indépendant (nouvelle suite) | `npx vitest run src/tests/unit/security/ManualAttendanceOverrideFinalGate.test.ts` | **17 / 17 PASS** |
| Suite reconstruction dérogation manuelle | `npx vitest run src/tests/unit/security/ManualAttendanceOverrideP0.test.ts` | **20 / 20 PASS** |
| Non-régression RBAC & Kiosk Attendance | `npx vitest run src/tests/unit/security/AttendanceP0RbacRemediation.test.ts` | **23 / 23 PASS** |
| **Total tests ciblés exécutés** | 3 fichiers Vitest combinés | **60 / 60 PASS (0 fail, 0 skip)** |
| Vérification TypeScript / Lint | `lint_applet` (`tsc --noEmit`) | **PASS (0 erreur)** |
| Compilation applicative | `compile_applet` (`npm run build`) | **PASS (Build succeeded)** |

### 4. Limitation résiduelle documentée (non bloquante)

- Pour une recherche textuelle partielle (sous-chaîne de nom) sur un tenant dépassant **2 000 employés**, la recherche s'arrête de façon bornée après 20 pages (`truncated: true`) afin de protéger le quota Firestore, tout en invitant l'opérateur à saisir l'email, le matricule ou l'ID exact (résolus en **O(1)** quelle que soit la taille du tenant).

### 5. Verdict final

**READY FOR COMMIT** — Tous les points critiques de la revue indépendante (recherche > 250 employés, unicité/doublons/sessions ouvertes/concurrence, conformité transactionnelle Firestore & intégrité SHA-256, matrice RBAC complète, verrou paie, quota/permissions fail-closed, unification UI, 60/60 tests, lint et build) sont validés. Aucun commit, push ou déploiement n'a été exécuté.

