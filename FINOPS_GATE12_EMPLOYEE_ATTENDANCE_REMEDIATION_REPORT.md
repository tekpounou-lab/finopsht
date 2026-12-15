# FINOPS — GATE 12 : RAPPORT DE REMÉDIATION ET MODERNISATION
## Module : `Employee Space → Ma Présence` (`/dashboard?tab=employeeSpace`)

**Date :** 15 décembre 2026  
**Référence d'audit :** `FINOPS_GATE11_EMPLOYEE_SPACE_ATTENDANCE_AUDIT_REPORT.md`  
**Matrice de tests associée :** `FINOPS_GATE12_EMPLOYEE_ATTENDANCE_TEST_MATRIX.md`  
**Verdict Gate 12 :** **PARTIAL** *(Toutes les remédiations logicielles, règles Firestore, index, tests unitaires/API/UI et vérifications de non-régression sont complétés et passent à 100 % — 199/199 tests exécutables verts et build de production réussi ; la certification dynamique de `firestore.rules` sur l'émulateur Firestore reste bloquée dans cet environnement faute de runtime Java (`which java` absent)).*

---

## 1. Résumé exécutif

La Gate 12 a remedié méthodiquement l'ensemble des défauts P0, P1, P2 et P3 documentés lors de la Gate 11 dans le parcours **Employee Space → Ma Présence** ainsi que ses dépendances critiques (Firestore Rules, Badges QR, Horloge serveur / Anti-spoofing, API Justificatifs, Calculateur SSOT, Paie, Analytics MTD, Mode Hors Ligne et UX collaborateur) sans casser les modules connectés (Kiosque QR, Dérogations manuelles, Paie, Supervision Manager/Owner, Congés et Plannings).

### Synthèse des acquis majeurs
- **Sécurité P0 (Lot A) :**
  - Durcissement complet de `firestore.rules` : isolation stricte par employé pour `attendance_records`, `attendance_logs`, `attendance_sessions`, `attendance_justifications` et `employee_badges` ; vérification `email_verified == true` dans `isSelfEmployeeRecord` ; fermeture totale des écritures client directes sur `attendance_justifications`, `employee_badges` et `attendance_idempotency` ; alignement du rôle `ACCOUNTANT` en self-service uniquement.
  - Signature cryptographique **HMAC-SHA256 v2** avec nonce et comparaison à temps constant (`crypto.timingSafeEqual`) dans `BadgeAdminService` + endpoint de vérification serveur `POST /api/staff/badges/verify` + statut complet du cycle de vie (`ACTIVE | PENDING | REVOKED | EXPIRED | NONE`).
  - **Horloge serveur autoritaire & anti-spoofing** dans `ServerAttendanceService` : rejet déterministe (`HTTP 422`) de tout `overrideTimestamp`, `deviceDate` ou `deviceTime` arbitraire en ligne (`TIMESTAMP_SPOOFING_REJECTED`, `DATE_SPOOFING_REJECTED`, `TIME_SPOOFING_REJECTED`), rejet des horodatages futurs (`FUTURE_TIMESTAMP_REJECTED`) et des événements hors ligne de plus de 72 h (`OFFLINE_WINDOW_EXCEEDED`), et bascule en révision superviseur (`requiresSupervisorReview: true`, `status: "PENDING_REVIEW"`) au-delà de 15 minutes de dérive hors ligne.
  - **Gouvernance API des justificatifs** : création de `POST /api/attendance/justifications`, `GET /api/attendance/my-justifications`, `POST /api/attendance/justifications/:id/review` et `GET /api/attendance/my-history` avec contrôle d'appartenance (anti-IDOR), idempotence, blocage des doublons `PENDING`, séparation des tâches **Maker-Checker** et journalisation dans `audit_logs`.
- **Intégrité métier P1 (Lot B) :**
  - Création d'une source de vérité unique (`src/domains/attendance/attendanceCalculator.ts`) consommée par `ServerAttendanceService`, `PayrollService`, `AnalyticsEngine`, `MyAttendanceSection`, `RecentClockIns` et `attendanceSSOT.ts`.
  - Élimination totale des fallbacks artificiels à **8 heures** : `plannedHours === 0` est strictement préservé ; aucune heure payée n'est créditée pour les sessions ouvertes, incomplètes, `FLAGGED`, `ABSENT` ou `EXCUSED` non payées.
  - Distinction stricte entre une session ouverte du jour (`IN_PROGRESS`, non anomalie) et une session non clôturée d'un jour passé (`INCOMPLETE`, anomalie à vérifier).
  - Alignement MTD de `MyWorkspace` et `AnalyticsEngine` borné à `todayStr` (fin des fausses alertes en début de mois et fin du basculement silencieux sur le mois précédent).
- **Modernisation UX & Fiabilité (Lots C, D, E) :**
  - Refonte complète de `MyAttendanceSection` : en-tête contextuel avec statut du jour, 7 cartes KPI dynamiques par période, sélecteur de période (`Aujourd'hui`, `Cette semaine`, `Ce mois`, `Cette quinzaine`, `Personnalisée`, `Tout l'historique`), filtre par statut canonique, tableau bureau + cartes mobiles responsives, panneau déroulant « Règles de calcul », bouton « Masquer le tableau » dissocié de la « Vue étendue », modale de détail journalier, workflow de justification connecté à l'API serveur, pagination et états de chargement/erreur/vide explicites.
  - Suppression des listeners Firestore globaux redondants (`onSnapshot` non borné dans `MyAttendanceSection` et `workspace_attendance_logs` dans `MyWorkspace`), bornage par `employeeId` dans `useAttendanceRecords` et `useEmployeeBadges`, correction définitive de `TransactionInactiveError` dans `offlineSync.ts` et ajout des index composites dans `firestore.indexes.json`.

### Contraintes strictes respectées
- Aucun déploiement Firebase (`firestore.rules` / `firestore.indexes.json`) ni Vercel effectué.
- Aucune donnée de production modifiée ni migration exécutée.
- Aucun `git commit` ni `git push` lancé.

---

## 2. Liste des défauts Gate 11 corrigés

| ID Gate 11 | Sévérité | Défaut identifié | Correction implémentée (Gate 12) | Statut |
|---|---|---|---|---|
| **G11-P0-01** | **P0** | Fuite cross-employé sur `attendance_records`, `attendance_logs`, `attendance_sessions`, `employee_badges` et `attendance_justifications` | Isolation stricte self-or-supervisor (`canReadTenantAttendance`, `canReadEmployeeBadge`) + `email_verified == true` dans `isSelfEmployeeRecord` + requêtes bornées par `employeeId` dans `useRepositories.ts` + endpoint `/api/attendance/my-history`. | **CORRIGÉ** *(règles vérifiées statiquement ; émulateur en attente de Java)* |
| **G11-P0-02** | **P0** | Falsification d'horodatage client (`deviceDate`, `deviceTime`, `overrideTimestamp`) et mode hors ligne non borné | Horloge serveur autoritaire dans `ServerAttendanceService` ; rejet `422` de tout spoofing en ligne ; contrôle strict `offlineCaptured` (futur > 5 min, fenêtre > 72 h, dérive > 15 min -> `PENDING_REVIEW` + `requiresSupervisorReview`) ; suppression des champs client dans `AttendanceRepository`, `MyWorkspace` et `useQRScanner`. | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P0-03** | **P0** | Badges QR sans HMAC cryptographique secret et écritures client directes possibles | Signature HMAC-SHA256 v2 avec nonce (`BADGE_HMAC_SECRET`), vérification timing-safe (`verifyBadgeHmacSignature`), route `POST /api/staff/badges/verify`, fermeture `allow create, update, delete: if false;` sur `employee_badges` dans `firestore.rules`. | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P0-04** | **P0** | Justificatifs écrits directement depuis le navigateur sans contrôle d'appartenance, d'idempotence ni de Maker-Checker | Fermeture de toutes les écritures client sur `attendance_justifications` ; création des routes backend sécurisées (`POST /api/attendance/justifications`, `GET /api/attendance/my-justifications`, `POST /api/attendance/justifications/:id/review`) avec anti-IDOR, idempotence, anti-doublon `PENDING`, Maker-Checker et audit log. | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P1-01** | **P1** | Divergences de calcul entre `ServerAttendanceService`, `PayrollService`, `AnalyticsEngine`, `attendanceSSOT` et l'UI + fallback artificiel à 8 h | Consolidation dans `src/domains/attendance/attendanceCalculator.ts` ; préservation de `plannedHours === 0` ; suppression de tous les fallbacks `: 8` (y compris dans `useQRScanner`, `attendanceSSOT` et `PayrollService`). | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P1-02** | **P1** | Session en cours du jour traitée comme anomalie/incomplète et sessions expirées non propagées atomiquement | Statut canonique `IN_PROGRESS` (non anomalie) pour toute session ouverte du jour vs `INCOMPLETE` pour les jours passés ; propagation atomique `FLAGGED` sur les 3 collections (`attendance_sessions`, `attendance_records`, `attendance_logs`). | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P1-03** | **P1** | Crédit abusif de 8 h en paie pour sessions incomplètes/FLAGGED et gestion ambiguë de `EXCUSED` | `resolvePayrollAttendanceDay` crédite strictement `0` heure payée sur session sans sortie, `FLAGGED`, `INCOMPLETE`, `ABSENT` et `EXCUSED` non payée ; ajout de `PayrollService.auditAttendanceForCycle` ; compatibilité rétroactive préservée pour les pénalités de retard historiques. | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P1-04** | **P1** | Faux score d'assiduité en début de mois (MTD vs mois complet) et basculement silencieux vers le mois précédent | Évaluation MTD bornée à `todayStr` dans `MyWorkspace` et alignée dans `AnalyticsEngine` ; commissions mensuelles non clôturées préservées sur le mois courant. | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P1-05** | **P1** | Confusion rôle administratif / identité employé (`emp_owner_self` synthétique, `ACCOUNTANT` bloqué, `AUDITOR` non isolé en UI) | `ACCOUNTANT` autorisé en self-attendance uniquement (`SELF_ONLY_ATTENDANCE_ROLES` + `firestore.rules`) ; `AUDITOR` strictement lecture seule avec bannière dédiée ; suppression du fallback synthétique `emp_owner_self` pour les mutations avec bannière « Profil RH non lié ». | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P1-06** | **P1** | Interface « Ma Présence » limitée, sans sélecteur de période, sans transparence de calcul ni vue mobile exploitable | Refonte complète de `MyAttendanceSection.tsx` (7 KPI par période, 6 modes de période, filtre statut, tableau + cartes mobiles, panneau « Règles de calcul », modale détail journalier, justificatifs serveur, actualisation et pagination). | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P1-07** | **P1** | `TransactionInactiveError` dans `offlineSync.ts` (appels HTTP dans une transaction IndexedDB ouverte) et ordre de synchronisation non garanti | Lecture en transaction `readonly` fermée avant tout appel réseau, tri déterministe (`CHECK_IN` avant `CHECK_OUT`), écriture post-réponse dans une nouvelle transaction `readwrite`, métadonnées de retry conservées en cas d'échec réseau ou de `CHECK_OUT` orphelin. | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P1-08** | **P1** | Listeners Firestore redondants et non bornés + collections manquantes dans `SubscriptionAccessControl` + index composites manquants | Suppression des `onSnapshot` globaux de `MyAttendanceSection` et `MyWorkspace` ; scoping `employeeId` + tri `date DESC` dans `useRepositories.ts` ; enregistrement de `attendance_logs`, `attendance_justifications` et `employee_badges` dans `SubscriptionAccessControl.ts` ; ajout des 3 index composites dans `firestore.indexes.json`. | **CORRIGÉ & VÉRIFIÉ** |
| **G11-P2/P3** | **P2/P3** | Bouton « Masquer l'historique » couplé à la modale, prochain shift codé en dur (`08:00 — 17:00`), `Expire: 2027` codé en dur, statuts badge incomplets, décalage UTC dans `RecentClockIns`, `setDoc` implicite dans `getRules`, matching QR par homonyme, fautes de français (`RÉFÉRANCE EMPLOYE`, `Synchronization...`), `"BRANCH-001"` codé en dur | Tous corrigés : bouton « Masquer le tableau » pur + bouton « Vue étendue » distinct ; `upcomingShift` calculé depuis `myShifts` (`Non disponible` si absent) ; date d'expiration réelle formatée et statuts `ACTIVE / PENDING / REVOKED / EXPIRED / NONE` dans `InteractiveQrBadge` et `MyBadgeSection` ; `formatDateOnlyFR` + `getTodayInBusinessTimezone` dans `RecentClockIns` ; suppression de l'écriture implicite dans `getRules` ; suppression du matching QR par nom/homonyme ; libellés français corrigés et `"BRANCH-001"` supprimé. | **CORRIGÉ & VÉRIFIÉ** |

---

## 3. Liste des défauts restant ouverts

| ID | Priorité | Description | Cause / Blocage | Action requise |
|---|---|---|---|---|
| **G12-OPEN-01** | **P0 (Certification Runtime)** | Les tests dynamiques `@firebase/rules-unit-testing` (`src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts`) n'ont pas pu être exécutés contre un émulateur Firestore réel. | Absence de runtime Java (`which java` → introuvable) dans le conteneur d'exécution. Les règles ont été vérifiées statiquement et la suite d'émulateur est prête, mais non certifiée à chaud. | Exécuter `firebase emulators:exec --only firestore "npx vitest run src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts"` dans un environnement disposant de Java 17+ avant déploiement des règles. |
| **G12-OPEN-02** | **P2 (Pré-existant hors périmètre Gate 12)** | Erreur TypeScript pré-existante dans `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts(204,61)` (`method_name` manquant sur un appel mock `CallMetadataOptions`). | Défaut pré-existant hors périmètre Gate 12 (non modifié pour respecter le principe de changement minimal). | Corriger le typage du test WIF lors d'un entretien dédié du module Auth/WIF. |

---

## 4. Architecture finale de `Ma Présence`

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                         UI Collaborateur (/workspace)                        │
│  MyWorkspace.tsx ──► MyAttendanceSection.tsx / RecentClockIns.tsx            │
│    • Aucun onSnapshot global non borné                                       │
│    • Identité canonique (jamais d'emp_owner_self synthétique pour écrire)    │
│    • BadgeRepository.getBadgeStatusByEmployee (ACTIVE/PENDING/REVOKED/EXP.)  │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │ Bearer Firebase ID Token
                                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                     Couche API Express (attendanceRoutes.ts)                 │
│  POST /api/attendance/check-in              POST /api/attendance/check-out   │
│  GET  /api/attendance/my-history            GET  /api/attendance/my-just...  │
│  POST /api/attendance/justifications        POST /api/attendance/just.../rev │
│  POST /api/staff/badges/verify              GET  /api/staff/badges/emp.../st │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │
                                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                    Couche Domaine & Sécurité Serveur                         │
│  • AttendanceAuthorizationService  (RBAC + ACCOUNTANT self-only + AUDITOR RO)│
│  • ServerAttendanceService         (Horloge serveur, Anti-Spoofing, Offline, │
│                                     Idempotence, Lock Paie, Maker-Checker)   │
│  • attendanceCalculator.ts (SSOT)  (Partagé Serveur / Paie / Analytics / UI) │
│  • BadgeAdminService               (HMAC-SHA256 v2 + timingSafeEqual)        │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │ Firebase Admin SDK (transactions atomiques)
                                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                     Firestore + Règles de Sécurité                           │
│  • attendance_records / attendance_logs / attendance_sessions (self/sup RO)  │
│  • attendance_justifications / employee_badges (client writes = false)       │
│  • attendance_idempotency (client read/write = false)                        │
│  • audit_logs (journalisation immuable de chaque décision critique)          │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 5. Source de vérité retenue pour les calculs

Le module **`src/domains/attendance/attendanceCalculator.ts`** constitue la **Source Unique de Vérité (SSOT)** pour tous les calculs de présence :

- `resolveAttendanceScheduleContext` : résout l'horaire prévu, la pause non rémunérée, la tolérance de retard, le seuil d'heures supplémentaires et `plannedHours` (préserve strictement `plannedHours === 0`, sans fallback artificiel à `8`).
- `calculateCheckInMetrics` : calcule le retard réel après application de `lateToleranceMinutes` et retourne le statut d'ouverture (`IN_PROGRESS` ou `PENDING_REVIEW` en cas de dérive hors ligne > 15 min).
- `calculateCheckOutMetrics` : gère les shifts standards et de nuit (`isOvernightShift` via timestamps ISO ou passage minuit), déduit la pause non rémunérée selon les règles tenant, détecte les durées aberrantes (`> maxShiftHours` -> `FLAGGED`, `actualHours = 0`, `paidHours = 0`), calcule les heures supplémentaires et les départs anticipés.
- `evaluateAttendanceRecordForDisplay` : évalue de manière uniforme tout enregistrement (historique ou v2) en distinguant `IN_PROGRESS` (aujourd'hui sans sortie, non anomalie) de `INCOMPLETE` (jour passé sans sortie, anomalie).
- `resolvePayrollAttendanceDay` : traduit chaque journée en heures payées pour `PayrollService` en garantissant `0` heure créditée pour les sessions ouvertes, `INCOMPLETE`, `FLAGGED`, `ABSENT` et `EXCUSED` non payée.
- `formatDateOnlyFR` / `formatDateShortFR` / `getTodayInBusinessTimezone` : formatage calendaire pur sans décalage UTC (`YYYY-MM-DD` jamais interprété en UTC minuit local).

Consommateurs unifiés sur ce SSOT : `ServerAttendanceService.ts`, `PayrollService.ts`, `AnalyticsEngine.ts`, `attendanceSSOT.ts`, `manualOverrideCalculator.ts`, `MyAttendanceSection.tsx`, `RecentClockIns.tsx`.

---

## 6. Modèle de statuts

`CanonicalAttendanceStatus` (`src/domains/attendance/attendanceCalculator.ts` & `src/types.ts`) :

| Statut canonique | Libellé FR | Heures payées | Anomalie | Justifiable |
|---|---|---|---|---|
| `NORMAL` | Présent | `actualHours` | Non | Non (sauf écart > 0,5 h) |
| `LATE` | En retard | `actualHours` | Oui | Oui |
| `OVERTIME` | Heures sup. | `actualHours` | Non | Non |
| `IN_PROGRESS` | En cours | `0` (en attente de sortie) | **Non** | Si retard / révision |
| `INCOMPLETE` | Incomplet | `0` (bloquant paie) | **Oui** | Oui |
| `ABSENT` | Absent | `0` | **Oui** | Oui |
| `EXCUSED` | Excusé | `plannedHours` si `excusedPaid`, sinon `0` | Non | Non |
| `FLAGGED` | Signalé | `0` (bloquant paie) | **Oui** | Oui |
| `PENDING_REVIEW` | En révision | En attente validation superviseur | **Oui** | Oui |

---

## 7. Modèle des périodes

Implémenté dans `computeAttendancePeriodRange` (`src/domains/attendance/attendanceCalculator.ts`) et exposé dans `MyAttendanceSection.tsx` :

- `TODAY` (**Aujourd'hui**) : `[todayStr, todayStr]` dans le fuseau de l'entreprise.
- `THIS_WEEK` (**Cette semaine**) : lundi à dimanche de la semaine courante, borné à `todayStr` pour le calcul MTD.
- `THIS_MONTH` (**Ce mois**) : du 1er du mois courant au dernier jour du mois (les évaluations d'assiduité MTD sont bornées à `todayStr`).
- `THIS_QUINZAINE` (**Cette quinzaine**) : alignée en priorité sur le `PayrollCycle` actif contenant `todayStr` ; sinon `01–15` ou `16–fin de mois`.
- `CUSTOM` (**Personnalisée**) : bornes libres `[customStart, customEnd]` choisies par l'utilisateur.
- `ALL` (**Tout l'historique**) : ensemble de l'historique paginé retourné par `/api/attendance/my-history`.

Les 7 cartes KPI (Jours travaillés, Heures travaillées, Heures prévues, Retards, Absences, Heures sup., À vérifier) et le tableau/cartes sont strictement recalculés sur la période active.

---

## 8. Contrats API modifiés ou créés

| Méthode & Route | Statut | Rôle & Sécurité |
|---|---|---|
| `POST /api/attendance/check-in` | **Durci** | Horloge serveur autoritaire ; rejet `422` de tout spoofing (`TIMESTAMP_SPOOFING_REJECTED`, `DATE_SPOOFING_REJECTED`, `TIME_SPOOFING_REJECTED`) ; mode `offlineCaptured` borné (`FUTURE_TIMESTAMP_REJECTED`, `OFFLINE_WINDOW_EXCEEDED`, `PENDING_REVIEW` si dérive > 15 min) ; `ACCOUNTANT` autorisé en self-only ; vérification HMAC-SHA256 v2 des badges QR ; verrouillage `423 PAYROLL_PERIOD_LOCKED`. |
| `POST /api/attendance/check-out` | **Durci** | Même politique horloge serveur / anti-spoofing / offline ; calculs via `calculateCheckOutMetrics` (pause, overnight, seuil `maxShiftHours` -> `FLAGGED`) ; propagation atomique sur les 3 collections. |
| `GET /api/attendance/my-history` | **Créé** | Retourne l'historique paginé strictement isolé à l'employé authentifié (fusion `attendance_records` + `attendance_logs` évaluée via SSOT), accompagné de ses justificatifs, règles tenant, fuseau horaire, cycles de paie et shifts. |
| `POST /api/attendance/justifications` | **Créé** | Soumission gouvernée d'un justificatif : validation note (`422 REASON_REQUIRED` / `INVALID_JUSTIFICATION_NOTE`), contrôle d'appartenance du pointage (anti-IDOR `403`), idempotence (`idempotencyKey`), blocage doublon `PENDING` (`409 DUPLICATE_PENDING_JUSTIFICATION`), journalisation `audit_logs`. |
| `GET /api/attendance/my-justifications` | **Créé** | Liste strictement bornée aux justificatifs de l'employé authentifié (ou de la portée branche/tenant pour superviseurs). |
| `POST /api/attendance/justifications/:id/review` | **Créé** | Validation/rejet (`APPROVED` / `REJECTED`) réservé aux rôles superviseurs dans leur périmètre branche/tenant, avec contrôle **Maker-Checker** strict (`403 MAKER_CHECKER_VIOLATION` si l'auteur tente de valider son propre justificatif) et écriture `audit_logs`. |
| `POST /api/staff/badges/verify` | **Créé** | Vérification cryptographique serveur d'un payload QR (`BadgeAdminService.verifyBadgePayload`, HMAC-SHA256 v2 timing-safe + statut `ACTIVE` + expiration). |

---

## 9. Modifications Firestore Rules et Indexes *(NON DÉPLOYÉES)*

### `firestore.rules`
- **`isSelfEmployeeRecord`** : exige désormais `request.auth.token.email_verified == true` lors de la correspondance par email (prévient toute usurpation par email non vérifié).
- **`canReadTenantAttendance(bizId, data)`** : lecture autorisée uniquement pour le propriétaire du document (`employeeId` / `firebase_uid` / `employee_uid`) ou un superviseur/auditeur dans son périmètre tenant/branche. Appliquée à `attendance_records`, `attendance_logs`, `attendance_sessions` et `attendance_justifications`.
- **`canReadEmployeeBadge(bizId, data)`** : un collaborateur ne peut lire que son propre badge ; les superviseurs/kiosque conservent la lecture dans leur périmètre.
- **`canWriteAttendanceForEmployeeWithBiz`** : intègre `accountant` en self-attendance uniquement (`isSelf`), tout en maintenant `auditor` / `guest` / `unassigned` strictement refusés.
- **Fermeture des écritures client directes :**
  - `attendance_justifications` : `allow create, update, delete: if false;` (100 % gouverné par API Admin SDK).
  - `employee_badges` : `allow create, update, delete: if false;` (100 % gouverné par `BadgeAdminService`).
  - `attendance_idempotency` : `allow read, write: if false;` (strictement interne serveur).

### `firestore.indexes.json`
Ajout de 3 index composites requis pour les requêtes bornées et paginées :
1. `attendance_justifications` : `(business_id ASC, employeeId ASC, createdAt DESC)`
2. `attendance_justifications` : `(business_id ASC, createdAt DESC)`
3. `employee_badges` : `(business_id ASC, employeeId ASC, status ASC)`

---

## 10. Liste complète des fichiers modifiés et créés

### Fichiers créés (6)
- `src/domains/attendance/attendanceCalculator.ts`
- `src/tests/unit/security/Gate12AttendanceSecurityAndAntiSpoofing.test.ts`
- `src/tests/unit/attendance/Gate12AttendanceCalculatorAndPayroll.test.ts`
- `src/tests/unit/attendance/Gate12OfflineSync.test.ts`
- `src/tests/unit/employee/Gate12MyAttendanceSection.test.tsx`
- `src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts`
- `FINOPS_GATE12_EMPLOYEE_ATTENDANCE_REMEDIATION_REPORT.md` *(ce rapport)*
- `FINOPS_GATE12_EMPLOYEE_ATTENDANCE_TEST_MATRIX.md` *(matrice de tests)*

### Fichiers modifiés (25)
- `.env.example`
- `firestore.rules`
- `firestore.indexes.json`
- `server.ts`
- `src/types.ts`
- `src/domains/attendance/AttendanceAuthorizationService.ts`
- `src/domains/attendance/ServerAttendanceService.ts`
- `src/domains/attendance/manualOverrideCalculator.ts`
- `src/domains/staff/services/BadgeAdminService.ts`
- `src/domains/analytics/services/AnalyticsEngine.ts`
- `src/routes/attendanceRoutes.ts`
- `src/services/payroll/PayrollService.ts`
- `src/services/security/SubscriptionAccessControl.ts`
- `src/repositories/AttendanceRepository.ts`
- `src/repositories/BadgeRepository.ts`
- `src/lib/attendanceSSOT.ts`
- `src/lib/offlineSync.ts`
- `src/hooks/useRepositories.ts`
- `src/hooks/useQRScanner.ts`
- `src/pages/employee/MyWorkspace.tsx`
- `src/pages/employee/components/MyAttendanceSection.tsx`
- `src/pages/employee/components/InteractiveQrBadge.tsx`
- `src/pages/employee/components/MyBadgeSection.tsx`
- `src/pages/employee/components/RecentClockIns.tsx`
- `src/pages/employee/components/WelcomeBanner.tsx`
- `src/tests/unit/security/AttendanceP0RbacRemediation.test.ts` *(alignement horloge & règles Gate 12)*
- `src/tests/unit/security/AttendanceP02SecurityRemediation.test.ts` *(alignement horloge & règles Gate 12)*
- `src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts` *(suppression d'horodatages client périmés sur 3 pointages en ligne)*

---

## 11. Tests exécutés et résultats exacts

### Suites Gate 12 et non-régression directe (19 fichiers — 18 exécutés, 1 skippé)
Commande exécutée :
```bash
npx vitest run \
  src/tests/unit/security/Gate12AttendanceSecurityAndAntiSpoofing.test.ts \
  src/tests/unit/attendance/Gate12AttendanceCalculatorAndPayroll.test.ts \
  src/tests/unit/attendance/Gate12OfflineSync.test.ts \
  src/tests/unit/employee/Gate12MyAttendanceSection.test.tsx \
  src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts \
  src/tests/unit/security/AttendanceP0RbacRemediation.test.ts \
  src/tests/unit/security/AttendanceP02SecurityRemediation.test.ts \
  src/tests/unit/security/ManualAttendanceOverrideFinalGate.test.ts \
  src/tests/unit/security/ManualAttendanceOverrideP0.test.ts \
  src/tests/unit/security/PayrollLockQuotaAndSecurityOptimization.test.ts \
  src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts \
  src/tests/unit/staff/BadgeLifecycleAndScanner.test.ts \
  src/tests/unit/staff/LeaveRequestAndBadgeDownload.test.ts \
  src/tests/unit/employee/MetricsCardsWorkspaceSync.test.tsx \
  src/tests/unit/workspace/Gate10SecurityAndPayrollRemediation.test.ts \
  src/tests/unit/workspace/WorkspaceRemediation.test.ts \
  src/tests/unit/PayrollCalculationEngine.test.ts \
  src/tests/unit/PayrollCalculationRules.test.ts \
  src/tests/unit/ShiftLock.test.ts
```

- **Résultat global Vitest :** **18/18 fichiers exécutables PASS**, **199 tests PASS**, **0 FAIL**, **2 SKIPPED** (`Gate12FirestoreRulesEmulator.test.ts` sans `FIRESTORE_EMULATOR_HOST`).
- **Build de production (`compile_applet` / `vite build`) :** **PASS** (0 erreur).
- **Vérification TypeScript (`lint_applet` / `tsc --noEmit`) :** **0 erreur** dans l'ensemble des fichiers Gate 12 (seule subsiste 1 erreur pré-existante hors périmètre dans `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts(204)`).

*(Le détail complet cas par cas est documenté dans `FINOPS_GATE12_EMPLOYEE_ATTENDANCE_TEST_MATRIX.md`.)*

---

## 12. Tests non exécutés et raisons

| Suite | Statut | Raison factuelle | Commande de reproduction en environnement cible |
|---|---|---|---|
| `src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts` (2 cas multi-acteurs : isolation lecture/écriture Firestore sur 6 collections + blocage writes client) | **SKIPPED (BLOQUÉ)** | Runtime Java absent dans le conteneur (`which java` → introuvable). Firebase CLI requiert Java (JDK 17+) pour démarrer `firestore` emulator. | `firebase emulators:exec --only firestore "npx vitest run src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts"` |

Aucune certification dynamique des règles Firestore n'est revendiquée tant que cette commande n'a pas été exécutée avec succès sur émulateur.

---

## 13. Résultats de non-régression

- **Pointage QR & Kiosque Smart Attendance :** `BadgeAttendanceProductionFix.test.ts`, `BadgeLifecycleAndScanner.test.ts`, `AttendanceP0RbacRemediation.test.ts` → **PASS**.
- **Dérogations manuelles & RBAC supervision (Owner/Manager) :** `ManualAttendanceOverrideFinalGate.test.ts`, `ManualAttendanceOverrideP0.test.ts`, `AttendanceP02SecurityRemediation.test.ts` → **PASS**.
- **Calcul de paie, pénalités & verrouillage de cycles clôturés :** `PayrollCalculationEngine.test.ts`, `PayrollCalculationRules.test.ts`, `PayrollLockQuotaAndSecurityOptimization.test.ts`, `Gate12AttendanceCalculatorAndPayroll.test.ts` → **PASS** *(une régression détectée sur les pénalités de retard historiques basées sur `variance` a été corrigée immédiatement dans `PayrollService.ts` et re-validée)*.
- **Espace Employé, Cartes KPI, Ventes & Finances, Congés & Shifts :** `MetricsCardsWorkspaceSync.test.tsx`, `Gate10SecurityAndPayrollRemediation.test.ts`, `WorkspaceRemediation.test.ts`, `LeaveRequestAndBadgeDownload.test.ts`, `ShiftLock.test.ts` → **PASS** *(une régression sur les commissions non clôturées du mois courant détectée par `MetricsCardsWorkspaceSync.test.tsx` a été corrigée immédiatement dans `MyWorkspace.tsx` et re-validée)*.

---

## 14. Risques résiduels

1. **Règles Firestore non encore exécutées sur émulateur Java :** un comportement subtil d'évaluation CEL/Firestore Rules (ex. requêtes `list` nécessitant des filtres exacts côté client) doit être confirmé par l'exécution de `Gate12FirestoreRulesEmulator.test.ts` avant déploiement.
2. **Secret `BADGE_HMAC_SECRET` en production :** `BadgeAdminService` s'appuie sur `process.env.BADGE_HMAC_SECRET` (avec repli contrôlé uniquement si absent en développement). Si la variable n'est pas provisionnée de manière identique sur toutes les instances serveur en production, les signatures v2 divergeraient entre redémarrages ou instances.
3. **Coexistence des badges v1 historiques :** la compatibilité de lecture v1 est volontairement conservée afin de ne pas bloquer brutalement les employés munis d'anciens badges actifs en production ; une rotation progressive vers v2 est recommandée.
4. **Détection de session ouverte sur changement de journée/fuseau :** dépend de la cohérence du champ `timezone` configuré dans `attendance_rules` (défaut `America/Port-au-Prince`).

---

## 15. Recommandations avant production

1. **Configurer les secrets serveur :** provisionner `BADGE_HMAC_SECRET` (clé aléatoire ≥ 32 octets) dans l'environnement serveur de production/staging (et vérifier `FORENSIC_HMAC_SECRET_V2`).
2. **Certifier dynamiquement `firestore.rules` :** exécuter `firebase emulators:exec --only firestore "npx vitest run src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts"` sur une machine CI/CD disposant de JDK 17+ afin de faire passer le verdict de `PARTIAL` à `PASS`.
3. **Déploiement ordonné et contrôlé :**
   - Étape 1 : Déployer d'abord `firestore.indexes.json` et vérifier que les 3 nouveaux index composites atteignent l'état `ENABLED`.
   - Étape 2 : Déployer le backend Express + frontend compilé (afin que les justificatifs et badges passent déjà par les API sécurisées).
   - Étape 3 : Déployer `firestore.rules` après validation en staging.
4. **Rotation progressive des badges :** déclencher depuis le panneau RH la régénération des badges actifs vers la version cryptographique `securityVersion: 2` (`HMAC-SHA256`).
5. **Audit pré-paie :** exploiter `PayrollService.auditAttendanceForCycle` avant clôture de quinzaine afin de résoudre toute journée `INCOMPLETE`, `FLAGGED` ou `PENDING_REVIEW` avant scellement.
