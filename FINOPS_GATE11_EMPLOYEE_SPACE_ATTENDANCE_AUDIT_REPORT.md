# FINOPS — GATE 11 : AUDIT DE STABILITÉ, SÉCURITÉ ET COHÉRENCE — EMPLOYEE SPACE / « MA PRÉSENCE »

**Date de l'audit :** 15 décembre 2026  
**Périmètre :** `/dashboard?tab=employeeSpace` → onglet **Employee Space → Ma Présence** (`MyWorkspace` / `MyAttendanceSection`) et ses intégrations (Smart Attendance, Badges QR, Backend API, Firestore, Analytics, Paie)  
**Mode d'exécution :** READ-ONLY strict (aucun fichier source, règle Firestore, index, test ou donnée de production modifié ; aucun commit, push ou déploiement)  
**Source de vérité inspectée :** Code réel présent dans `/app/applet`

---

## 1. Verdict Global

```text
FAIL
```

**Justification factuelle :**  
Bien que le moteur d'autorisation serveur (`AttendanceAuthorizationService` + `ServerAttendanceService`) et le cycle de vie des badges (`BadgeAdminService`) possèdent une base RBAC et un verrouillage transactionnel de paie (`PAYROLL_PERIOD_LOCKED`) solides sur les overrides manuels, l'audit du parcours **Employee Space → Ma Présence** révèle **4 défauts critiques P0** (fuites de données inter-employés sur toutes les collections de présence et sur `employee_badges` incluant les `qrPayload`/`signature` des collègues, falsification d'horodatage et de date côté client sur `/api/attendance/check-in` et `/api/attendance/check-out`, écritures directes client Firestore insuffisamment gouvernées) et **10 défauts majeurs P1** (calculs incohérents entre 4 moteurs, shifts en cours comptabilisés en anomalie `-8h` et en retard, fabrication d'heures `8h`, paie créditant `8h` sur un pointage incomplet ou une absence excusée, `status: "NORMAL"` codé en dur sur check-in/check-out, transaction IndexedDB cassée en mode hors-ligne, 4 abonnements Firestore redondants sans `orderBy`, absence totale de filtrage par période / rafraîchissement / états de chargement et d'erreur, bouton « Masquer l'historique » cassé).

L'onglet **Ma Présence** n'est **pas prêt pour une mise en production sécurisée et fiable** sans remédiation préalable.

---

## 2. État de la Page et du Parcours Utilisateur

| Parcours / Capacité (Phase 2) | Statut | Diagnostic Factuel |
|---|---|---|
| **Affichage du statut du jour** | **DÉFECTUEUX** | Aucun bandeau « Statut du jour » dédié dans `MyAttendanceSection`. Sur `MyWorkspace`, `isCheckedIn` (`MyWorkspace.tsx:890-891`) n'est visible que sur le bouton du `WelcomeBanner` (masqué pour les `EMPLOYEE`/`TELLER`, `:1024`). Un pointage en cours apparaît dans `MyAttendanceSection` en **anomalie `-8h`** (`MyAttendanceSection.tsx:269-274`). |
| **Affichage des pointages et historique** | **DÉFECTUEUX** | Tableau inline + modale complète présents, mais sans pagination, triés en JS sur une tranche arbitraire `limit(500)` sans `orderBy("date", "desc")` (`MyAttendanceSection.tsx:54-58`, `MyWorkspace.tsx:360`, `useRepositories.ts:133-153`). Cliquer sur « Masquer l'historique » ouvre systématiquement la modale (`MyAttendanceSection.tsx:222-225`). |
| **Cohérence dates / heures / fuseaux** | **DÉFECTUEUX** | `ServerAttendanceService.checkInWithAdmin` et `checkOutWithAdmin` font confiance aux `deviceDate`/`deviceTime` client (`:1404-1406`, `:1806-1808`) au lieu du fuseau métier (`attendance_rules.timezone`, défaut `America/Port-au-Prince`), et `RecentClockIns.tsx:79` parse `YYYY-MM-DD` en UTC (`new Date(r.date)`), créant un décalage de `-1 jour` en Haïti (UTC-5). |
| **Retards, absences et heures travaillées** | **DÉFECTUEUX** | `checkInWithAdmin`/`checkOutWithAdmin` écrivent **toujours** `status: "NORMAL"` (`:1493`, `:1961`) sans jamais calculer `LATE`, `lateMinutes`, `OVERTIME`, ni déduire les pauses. `MyAttendanceSection` confond `LATE`, `ABSENT`, départs anticipés et shifts en cours dans « Anomalies / Retards » (`:127`). `ABSENT` et `EXCUSED` n'ont aucun KPI ni badge distinct. |
| **Filtrage par période (jour/semaine/mois/custom)** | **ABSENT** | Aucun sélecteur de période, ni recherche, ni filtre par statut dans `MyAttendanceSection.tsx`. Les KPI agrègent l'intégralité des enregistrements chargés (toutes périodes confondues), tandis que `MetricsCards` (Dashboard) affiche le mois en cours (ou bascule silencieusement vers le dernier mois contenant un pointage, `MyWorkspace.tsx:685-702`). |
| **Rafraîchissement des données** | **PARTIEL / DÉFECTUEUX** | Repose sur des listeners Firestore `onSnapshot` (4 flux concurrents !), sans bouton de rafraîchissement manuel ni synchronisation avec `attendance_justifications`. |
| **Jours sans pointage** | **ABSENT** | Aucune grille calendrier / détection des jours ouvrés non pointés ou jours fériés. |
| **Pointages incomplets (entrée sans sortie)** | **DÉFECTUEUX** | Comptés comme `-8h` et « Anomalies / Retards » en cours de journée ; si oubliés la veille, le lendemain `ServerAttendanceService` passe `attendance_sessions.status` à `"FLAGGED"` mais laisse `attendance_logs.status` et `attendance_records.status` à `"NORMAL"` (`:1605-1638`). `PayrollService.ts:431` crédite même **`8h` payées** pour tout enregistrement non-`ABSENT` ayant `realHours === 0` ! |
| **Gestion erreurs & chargements** | **DÉFECTUEUX** | Aucun spinner/skeleton de chargement dans `MyAttendanceSection`, aucun état d'erreur UI pour le listener Firestore (erreurs avalées par `console.warn`, `:81-83`). Seul le formulaire de justification affiche un message d'erreur. |
| **Soumission de justificatif** | **DÉFECTUEUX** | Écriture directe SDK client vers `attendance_justifications` (`AttendanceRepository.ts:695-709`), sans API serveur, sans idempotence, sans contrôle d'existence/propriété de `attendanceId`, sans affichage des justificatifs déjà soumis (re-soumission infinie possible), et échoue (`permission-denied`) pour `ACCOUNTANT`/`AUDITOR` et profils liés par email uniquement. |
| **Affichage Mobile / Desktop** | **PARTIEL** | `overflow-x-auto` sur le tableau, grille responsive `grid-cols-1 md:grid-cols-3`, mais modale plein écran avec tableau 7 colonnes dense et labels tronqués sur mobile ; bouton toggle/modale confus. |

---

## 3. Cartographie Complète du Module (Phase 1)

### 3.1 Composants Frontend
- **Shell & Routage :** `src/components/DashboardShell.tsx` (`:103-143`, `:600-630`) — monte `<MyWorkspace>` lorsque `normalizedActiveTab === "employeeSpace"`, en lui passant `attendanceRecords`, `employees`, `employeeBadges`, `employeeContracts`, `payrollRecords`, `payrollCycles`, `attendanceRules`, `businessSettings` et un callback vide `onAddAttendanceSim={() => {}}`.
- **Portail Employé Principal :** `src/pages/employee/MyWorkspace.tsx` (1387 lignes) — résout l'identité (`resolvedEmployee`, `:229-305`), fusionne les sources de présence (`combinedAttendance`, `:396-424`), calcule la scorecard via `AnalyticsEngine.generateSnapshot` (`:744-780`), gère `handleClockIn` (`:894-988`) et rend les onglets dont :
  - **En-tête :** `src/pages/employee/components/WelcomeBanner.tsx` (bouton Pointer Entrée/Sortie uniquement pour `SUPERVISOR`/`MANAGER`/`OWNER`/`SUPER_ADMIN`, `:28-29`, `MyWorkspace.tsx:1024`).
  - **KPIs Dashboard :** `src/pages/employee/components/MetricsCards.tsx` (Carte 1 `PRÉSENCE (MOIS EN COURS)`).
  - **Onglet « Ma Présence » :** `src/pages/employee/components/MyAttendanceSection.tsx` (503 lignes) — 3 cartes KPI, bouton toggle/modale historique, tableau d'historique inline, modale plein écran (portail `document.body`), modale de justification.
  - **Onglet « Mon Badge QR » :** `src/pages/employee/components/MyBadgeSection.tsx` + `src/pages/employee/components/InteractiveQrBadge.tsx` (rend le QR à partir de `activeBadge.qrPayload`, affiche un texte codé en dur `"Expire: 2027"`, `:211`).
  - **Composant orphelin / auxiliaire :** `src/pages/employee/components/RecentClockIns.tsx` (parsing date UTC risqué `:79`).
- **Kiosque Smart Attendance & Scanner QR :**
  - `src/hooks/useQRScanner.ts` (650 lignes) — décode QR (JSON / Base64 / `FINOPS::` / `BADGE::` / `HMAC::`), valide localement via `verifyScannedBadgeSecurity` et `authorizeAttendanceAction`, envoie en ligne vers `AttendanceRepository.checkIn/checkOut` ou en file hors-ligne via `queueAttendanceLog`.
  - `src/domains/attendance/clientActorResolver.ts` — résolution acteur client + `verifyScannedBadgeSecurity`.

### 3.2 Contextes, Hooks, Services & Repositories
- `src/contexts/BusinessContext.tsx` (`:273, 288-289`) → consomme `useAttendanceRecords`, `useEmployeeBadges`, `useAttendanceRules`.
- `src/hooks/useRepositories.ts` (`:119-185`, `:500-539`) — abonnements temps réel `attendance_logs`, `attendance_records`, `employee_badges`, `attendance_rules`.
- `src/services/firestore/realtimeManager.ts` + `src/services/security/SubscriptionAccessControl.ts` — registre et garde-fou client des listeners `onSnapshot`.
- `src/repositories/AttendanceRepository.ts` (953 lignes) — client HTTP `/api/attendance/*` (`checkIn`, `checkOut`, `override`, `bulk-import`, `delete`, `adjustments`, `employees/search`, `record`) + lectures/écritures Firestore directes (`getActiveSession`, `getRules`, `saveRules`, `submitJustification`).
- `src/repositories/BadgeRepository.ts` (268 lignes) — lecture Firestore `employee_badges` avec fallback `/api/staff/badges/employee/:employeeId`, mutations via `/api/staff/badges/*`.
- `src/lib/attendanceSSOT.ts` — utilitaires `calculateAttendanceVariance`, `getDeviceLocalDate`, `getDeviceLocalTime`, `findEmployeeByQrPayload`.
- `src/lib/offlineSync.ts` — file IndexedDB `finops-offline-db` / `attendance_queue` et boucle `syncAttendanceQueue`.
- `src/domains/analytics/services/AnalyticsEngine.ts` (`:56-120`, `:2709-2823`) — calcul `attendanceConsistencyScore`, `latenessScore`, `totalHours`.
- `src/services/payroll/PayrollService.ts` (`:228-235`, `:293-357`, `:409-480`) — lecture `attendance_records` et calcul heures/pénalités/heures sup.

### 3.3 API Backend & Services Serveur
- **Routes Présence (`src/routes/attendanceRoutes.ts`, monté sur `/api/attendance`) :**
  - `POST /api/attendance/check-in` (`:155-187`)
  - `POST /api/attendance/check-out` (`:189-224`)
  - `GET /api/attendance/employees/search` (`:226-266`)
  - `GET /api/attendance/record` (`:268-319`)
  - `POST /api/attendance/override` (`:321-357`)
  - `POST /api/attendance/bulk-import` (`:359-387`)
  - `POST /api/attendance/delete` (`:389-417`)
  - `POST /api/attendance/adjustments` (`:419-455`)
  - `POST /api/attendance/adjustments/approve` (`:457-493`)
- **Routes Badges (`server.ts:3323-3430`) :**
  - `POST /api/staff/badges/generate` (`:3323`)
  - `POST /api/staff/badges/:badgeId/activate` (`:3352`)
  - `GET /api/staff/badges/employee/:employeeId` (`:3384`)
  - `POST /api/staff/badges/:badgeId/revoke` (`:3408`)
- **Services Domaine Serveur :**
  - `src/domains/attendance/ServerAttendanceService.ts` (4004 lignes)
  - `src/domains/attendance/AttendanceAuthorizationService.ts` (872 lignes)
  - `src/domains/attendance/manualOverrideCalculator.ts` (535 lignes)
  - `src/domains/staff/services/BadgeAdminService.ts` (746 lignes)

### 3.4 Collections Firestore, Règles et Sources Dupliquées
**Collections impliquées :** `attendance_logs`, `attendance_records`, `attendance_sessions`, `attendance_status`, `attendance_events`, `attendance_justifications`, `attendance_adjustment_requests`, `attendance_idempotency`, `attendance_rules`, `employee_badges`, `shifts`, `payroll_cycles`, `employees`, `users`.

**Flux complet des données & Sources dupliquées :**
```text
[Pointage] Frontend (MyWorkspace / useQRScanner)
  → POST /api/attendance/check-in|check-out (authenticateToken)
  → ServerAttendanceService (Admin SDK transaction)
  → Écrit dans 5 collections : attendance_sessions + attendance_logs + attendance_records + attendance_status + attendance_events (+ audit_logs)

[Lecture Ma Présence] — 4 FLUX FIRESTORE SIMULTANÉS ET REDONDANTS :
  1. BusinessContext → useAttendanceRecords → onSnapshot(attendance_logs, limit 500) [filtre employeeId uniquement si role === "EMPLOYEE"]
  2. BusinessContext → useAttendanceRecords → onSnapshot(attendance_records, limit 500) [même filtre]
  3. MyWorkspace.tsx:360 → onSnapshot(attendance_logs, business_id == bizId, limit 500) [SANS employeeId, si role === "EMPLOYEE"]
  4. MyAttendanceSection.tsx:54 → onSnapshot(attendance_logs, business_id == bizId, limit 500) [SANS employeeId, POUR TOUS LES RÔLES]
  + MyWorkspace.tsx:416 → fusionne en plus `optimisticAttendance` en mémoire locale.
```

---

## 4. Liste Détaillée des Problèmes Classés par Priorité

### 🔴 P0 — CRITIQUES (Sécurité, Fuite de Données, Intégrité des Pointages)

#### P0-01 — Fuite inter-employés de toutes les collections de présence dans `firestore.rules`
- **Fichier / Lignes :** `firestore.rules:736-746`, `firestore.rules:1735-1786`
- **Fonction / Règle :** `match /attendance_justifications/{id}`, `attendance_adjustment_requests`, `attendance_logs`, `attendance_records`, `attendance_sessions`, `attendance_events`, `attendance`, `attendance_status`, `attendance_idempotency`
- **Cause technique :** Toutes ces règles autorisent `allow get` et `allow list` sur simple vérification `isTenantScoped(getBusinessId(resource.data))`, sans aucune restriction par rôle (`OWNER`/`MANAGER`/`SUPERVISOR`/`AUDITOR`) ni vérification `isSelfEmployeeRecord(resource.data)` pour les `EMPLOYEE` / `TELLER`.
- **Conséquence fonctionnelle / sécurité :** N'importe quel `EMPLOYEE` du tenant peut lire **l'intégralité des pointages, horaires, géolocalisations GPS (`locationGeo`), motifs d'override RH et justificatifs personnels/médicaux (`attendance_justifications.note`) de tous ses collègues et dirigeants**. De plus, `MyWorkspace.tsx:360` et `MyAttendanceSection.tsx:54` exploitent activement cette faille en téléchargeant jusqu'à 500 pointages du tenant dans le navigateur de chaque employé puis en filtrant en JavaScript.
- **Scénario de reproduction :** Connecté en tant que `EMPLOYEE` du tenant `biz_A`, ouvrir la console ou exécuter `getDocs(query(collection(db, "attendance_logs"), where("business_id", "==", "biz_A")))` ou `attendance_justifications`. Firestore retourne les documents de tous les autres employés de `biz_A`.
- **Correction recommandée :** Restreindre `get`/`list` sur `attendance_logs`, `attendance_records`, `attendance_sessions`, `attendance_events`, `attendance_status`, `attendance_justifications` et `attendance_adjustment_requests` aux rôles autorisés (`isTenantPayrollOrHrReader` / `isAttendanceSupervisor` / `isTenantAdminOrManager`) OU à l'employé lui-même (`isSelfEmployeeRecord(resource.data)`), fermer `attendance_idempotency` au client (`allow read, write: if false`), et ajouter `where("employeeId", "==", selfEmpId)` + `orderBy("date", "desc")` sur les requêtes client (ou servir la lecture via endpoint serveur dédié).

#### P0-02 — Fuite des secrets de badges QR (`qrPayload` / `signature`) de tous les collègues + écriture client ouverte sur `employee_badges`
- **Fichier / Lignes :** `firestore.rules:1715-1732`, `src/hooks/useRepositories.ts:500-507`, `src/domains/staff/services/BadgeAdminService.ts:248-289`
- **Fonction / Composant :** `match /employee_badges/{badgeId}`, `useEmployeeBadges`, `BadgeAdminService.generateOrGetBadge`
- **Cause technique :**
  1. `BadgeAdminService.ts:248-261` génère une signature aléatoire (`sig_<32 hex>`) stockée **en clair** dans `employee_badges.signature`, `tokenHash` et `qrPayload` (il ne s'agit pas d'un HMAC dynamique vérifié contre un secret serveur, mais d'un jeton porteur statique en base).
  2. `firestore.rules:1719,1726` accorde `allow get, list: if isTenantScoped(...)` à **tous** les utilisateurs du tenant.
  3. `useEmployeeBadges` (`useRepositories.ts:500-507`), appelé dans `BusinessContext.tsx:288` pour chaque utilisateur connecté, télécharge automatiquement les 500 badges du tenant dans le navigateur de chaque `EMPLOYEE`.
  4. `firestore.rules:1730` laisse encore `allow write: if isTenantAdminOrManager(...)` en écriture client directe, contournant `BadgeAdminService` et l'audit serveur.
- **Conséquence fonctionnelle / sécurité :** Tout `EMPLOYEE` reçoit en mémoire navigateur les `qrPayload` et `signature` valides de **tous ses collègues** (y compris caissiers, superviseurs, managers) et peut générer leur QR code pour effectuer du pointage frauduleux (buddy-punching) sur une borne kiosque.
- **Scénario de reproduction :** Connecté en `EMPLOYEE`, inspecter les réponses Firestore de `employee_badges` chargées au montage de `BusinessContext` : chaque document collègue expose `qrPayload` et `signature` en clair.
- **Correction recommandée :** Restreindre `employee_badges` dans `firestore.rules` à `allow write, delete: if false` (Admin SDK uniquement) et `allow get, list` aux rôles RH/Kiosque autorisés ou à l'employé propriétaire uniquement (en persistant `firebase_uid` sur `employee_badges` lors de l'émission), et ne charger dans `useEmployeeBadges` que le badge de l'employé connecté pour le rôle `EMPLOYEE`. Migrer vers une signature HMAC-SHA256 signée par clé secrète serveur non stockée dans le document lisible par le client.

#### P0-03 — Falsification arbitraire d'horodatage et de date côté client sur `/api/attendance/check-in` et `/api/attendance/check-out`
- **Fichier / Lignes :** `src/routes/attendanceRoutes.ts:168-178, 202-215`, `src/domains/attendance/ServerAttendanceService.ts:1402-1406, 1563-1588, 1804-1808, 1890-1899`
- **Fonction :** `POST /api/attendance/check-in`, `POST /api/attendance/check-out`, `ServerAttendanceService.checkInWithAdmin`, `ServerAttendanceService.checkOutWithAdmin`
- **Cause technique :**
  1. Les routes transmettent `req.body` brut sans filtrage vers `ServerAttendanceService`.
  2. `checkInWithAdmin:1402` et `checkOutWithAdmin:1804` exécutent `const localNow = input.overrideTimestamp ? new Date(input.overrideTimestamp) : new Date();` **sans aucun contrôle de rôle** ni validation de plage temporelle.
  3. Même sans `overrideTimestamp`, `dateStr = (input.deviceDate && toDateOnly(input.deviceDate)) || ...` (`:1404`, `:1806`) et `timeStr = input.deviceTime || ...` (`:1405`, `:1807`) font aveuglément confiance à la date et l'heure envoyées par le client.
- **Conséquence fonctionnelle / sécurité :** Tout `EMPLOYEE` autorisé à faire son self check-in/out peut forger n'importe quelle heure d'arrivée (`08:00` au lieu de `11:30`), fabriquer 14 heures de travail sur une journée passée ou future via `overrideTimestamp`, contourner le contrôle anti-doublon journalier (`prevDate === dateStr`, `:1583`), ou contourner un verrouillage de période de paie en soumettant un `deviceDate` hors cycle verrouillé.
- **Scénario de reproduction :** En tant qu'`EMPLOYEE`, envoyer `POST /api/attendance/check-in` avec `{ employeeId: "<self>", method: "MANUAL", overrideTimestamp: "2026-04-02T07:00:00.000Z", deviceDate: "2026-04-02", deviceTime: "07:00:00" }` suivi de `POST /api/attendance/check-out` avec `overrideTimestamp: "2026-04-02T21:00:00.000Z"`. Le serveur persiste `14.00h` travaillées (`200 OK`) avec `status: "NORMAL"`.
- **Correction recommandée :** Supprimer la confiance accordée à `overrideTimestamp`, `deviceDate` et `deviceTime` pour les pointages standards : calculer `dateStr` et `timeStr` exclusivement côté serveur à partir de `new Date()` converti dans le fuseau métier du tenant (`attendance_rules.timezone`, via `getTodayInBusinessTimezone`). Si la synchronisation hors-ligne doit conserver un horodatage capturé, restreindre `offlineTimestamp` aux seuls opérateurs autorisés, borner la dérive maximale, marquer `offlineCaptured: true` pour revue superviseur et rejeter toute date future ou antérieure à la fenêtre autorisée.

#### P0-04 — Soumission de justificatif par écriture Firestore client directe, non idempotente et non validée
- **Fichier / Lignes :** `src/pages/employee/components/MyAttendanceSection.tsx:131-158`, `src/repositories/AttendanceRepository.ts:682-720`, `firestore.rules:532-596, 736-746`
- **Fonction :** `MyAttendanceSection.handleSubmitJustification`, `AttendanceRepository.submitJustification`, `canWriteAttendanceForEmployee`
- **Cause technique :**
  1. Le bouton « Transmettre au RH » écrit directement dans `attendance_justifications` depuis le SDK client (`setDoc`), sans passer par une API serveur.
  2. `firestore.rules:739-740` ne vérifie ni que `attendanceId` existe, ni qu'il appartient à `employeeId`, ni l'unicité (permet un spam illimité de justificatifs pour le même jour ou un `attendanceId` inexistant).
  3. À l'inverse, `canWriteAttendanceForEmployeeWithBiz` (`firestore.rules:562`) bloque `ACCOUNTANT` et `AUDITOR` (`!(getActorRoleLower() in ['auditor', 'guest', 'unassigned', 'accountant', ''])`) et `canActorWriteAttendanceForTargetEmployeeDoc` (`:533-534`) n'accepte pas la liaison par email : un comptable ou un employé lié uniquement par email reçoit un `permission-denied` alors que le bouton lui est affiché.
- **Conséquence fonctionnelle / sécurité :** Spam/usurpation de `attendanceId` possible pour les `EMPLOYEE`, tandis que des utilisateurs légitimes (`ACCOUNTANT`, profils legacy email) sont bloqués sans explication claire. Aucune consultation de l'état des justificatifs soumis (PENDING/APPROVED/REJECTED) n'existe dans `MyAttendanceSection`.
- **Scénario de reproduction :** Cliquer sur « Justifier » 5 fois sur le même pointage (ou avec des espaces `"   "`, `required` HTML sans `.trim()`) : 5 documents `PENDING` sont créés sans blocage ni indication dans l'UI. Avec un compte `ACCOUNTANT`, la soumission échoue avec `Missing or insufficient permissions`.
- **Correction recommandée :** Créer un endpoint serveur `POST /api/attendance/justifications` (et verrouiller `attendance_justifications` en `allow create, update, delete: if false` côté client), valider l'identité côté serveur, vérifier que `attendanceId` existe et appartient à l'employé dans le tenant, imposer une contrainte d'unicité/idempotence et afficher le statut du justificatif dans le tableau « Ma Présence ».

---

### 🟠 P1 — MAJEURS (Exactitude Calculs, Paie, Fiabilité Temps Réel, Mode Hors-Ligne, UX Bloquante)

#### P1-01 — `ServerAttendanceService` écrit toujours `status: "NORMAL"` au check-in/check-out sans évaluer retards, pauses, heures prévues ou heures sup
- **Fichier / Lignes :** `src/domains/attendance/ServerAttendanceService.ts:1488-1501`, `:1605-1638`, `:1897-1969`
- **Fonction :** `checkInWithAdmin`, `checkOutWithAdmin`
- **Cause technique :**
  1. `checkInWithAdmin:1490-1493` fixe en dur `plannedHours: isUnplanned ? 0 : 8` et `status: "NORMAL"` sans consulter `attendance_rules` (`scheduledStartTime`, `lateToleranceMinutes`, `standardHoursPerDay`) ni les horaires du shift trouvé dans `shifts`.
  2. `checkOutWithAdmin:1897-1961` fixe en dur `status: "NORMAL"`, ne calcule jamais `LATE`, `lateMinutes`, `OVERTIME`, `overtimeMinutes`, n'applique aucune déduction de pause (`unpaidBreakMinutes`/`breakMinutes`), et n'impose aucun plafond de durée (un oubli de sortie clôturé 48h plus tard produit `realHours: 48`, `status: "NORMAL"`).
  3. Lorsqu'une session de la veille est auto-flaggée (`:1605-1638`), seul `attendance_sessions.status` passe à `"FLAGGED"` ; `attendance_logs.status` et `attendance_records.status` restent `"NORMAL"`.
- **Conséquence fonctionnelle :** Les retards ne sont **jamais** détectés automatiquement (taux de retard bloqué à `0%` dans `MetricsCards` sauf override manuel), les shifts planifiés ≠ 8h sont faux, les pauses non payées ne sont déduites que sur override manuel (`manualOverrideCalculator.ts:491-505`) et jamais au pointage réel.
- **Scénario de reproduction :** Pointer à 09:45 pour un horaire 08:00 (tolérance 15 min) et sortir à 18:30 via QR ou `handleClockIn` : le document persisté porte `status: "NORMAL"`, `lateMinutes: undefined`, `breakMinutesApplied: undefined`.
- **Correction recommandée :** Aligner `checkInWithAdmin` et `checkOutWithAdmin` sur les règles `attendance_rules` et `shifts` (en réutilisant `manualOverrideCalculator` / un calculateur SSOT unique) pour évaluer `plannedHours`, `lateMinutes`, `status` (`NORMAL`/`LATE`/`OVERTIME`/`INCOMPLETE`/`FLAGGED`), déduction des pauses configurées et plafond de durée maximale.

#### P1-02 — Calculs erronés, fabrication d'heures et fausses anomalies dans `MyAttendanceSection.tsx`
- **Fichier / Lignes :** `src/pages/employee/components/MyAttendanceSection.tsx:126-129, 269-295, 378-405` et `src/lib/attendanceSSOT.ts:83-89`
- **Composant / Fonction :** `MyAttendanceSection`, `calculateAttendanceVariance`
- **Cause technique :**
  1. `planned = record.plannedHours || 8` (`:269`, `:378`) et `calculateAttendanceVariance` (`attendanceSSOT.ts:85` : `Number(plannedHours) > 0 ? ... : 8`) écrasent `plannedHours === 0` (jours non ouvrés / shifts non planifiés / jours fériés) par `8h`.
  2. `real = record.realHours !== undefined && record.realHours !== null ? record.realHours : (record.checkOut ? 8 : 0)` (`:270`, `:379`) **invente 8h travaillées** si `realHours` est absent sur un enregistrement clôturé.
  3. Pour un shift **en cours** (`checkIn` présent, `checkOut: null`, `realHours: 0`), `variance = -8`, `isAnomaly = true` (`:274`) : le pointage actif du jour est affiché en rouge/ambre comme anomalie, compté dans le KPI **« Anomalies / Retards »** (`:127`) et propose le bouton **« Justifier »** pendant que l'employé est au travail !
  4. `totalDays = myRecords.length` (`:126`) compte les jours `ABSENT`, `EXCUSED` et éventuels doublons comme « Jours Pointés ».
  5. Les statuts `ABSENT`, `EXCUSED`, `FLAGGED` tombent dans le `else` indigo (`:292`, `:401`) identique à `OVERTIME`.
- **Conséquence fonctionnelle :** L'employé voit des faux négatifs/positifs alarmants chaque jour travaillé (compteur d'anomalies faussé, écart `-8h` en plein shift, absences stylées comme des heures supplémentaires).
- **Scénario de reproduction :** Pointer à 08:00 et ouvrir « Ma Présence » à 08:05 : la ligne du jour affiche `0h / 8h`, écart `-8h`, le KPI « Anomalies / Retards » passe à `1` et le bouton « Justifier » apparaît.
- **Correction recommandée :** Distinguer explicitement l'état `EN COURS` (`checkIn && !checkOut` du jour courant : écart `—`, pas d'anomalie, pas de bouton « Justifier ») de `INCOMPLET` (jour antérieur sans sortie) ; ne jamais substituer `0` par `8` ; mapper explicitement chaque statut (`NORMAL`, `LATE`, `OVERTIME`, `ABSENT`, `EXCUSED`, `FLAGGED`, `IN_PROGRESS`, `INCOMPLETE`) avec badges et KPI dédiés.

#### P1-03 — Divergence majeure Paie ↔ Ma Présence : `PayrollService` crédite `8h` payées sur pointage incomplet ou `EXCUSED`
- **Fichier / Lignes :** `src/services/payroll/PayrollService.ts:228-235, 421-441`
- **Fonction :** `PayrollService.generatePayrollForCycle`
- **Cause technique :**
  1. `PayrollService.ts:230` lit uniquement `attendance_records` avec `limit(500)` sans `orderBy`, et ne fusionne pas `attendance_logs` si un ancien enregistrement n'existe que dans `attendance_logs`.
  2. `PayrollService.ts:423-431` calcule : si `realHours` (et alias) vaut `0`, alors **`att.status !== "ABSENT" ? (att.plannedHours || 8) : 0`**. Ainsi, une session **non clôturée (`checkOut: null`, `realHours: 0`)**, une session **`FLAGGED`** (dont le statut sur `attendance_records` reste `"NORMAL"`), ou une journée **`EXCUSED`** à `0h` est automatiquement créditée de **`8h` travaillées pleines** en paie !
  3. Pour les retards (`:435-437`), `PayrollService` ignore `att.lateMinutes` et utilise `Math.abs(att.variance * 60)` (qui peut refléter des heures sup plutôt qu'un retard) ou un forfait codé en dur de `15` min.
- **Conséquence fonctionnelle :** Un employé qui oublie de pointer sa sortie (ou dont la session est flaggée) est payé 8h complètes automatiquement en paie alors que « Ma Présence » lui affiche `0h` et `-8h` d'écart.
- **Scénario de reproduction :** Créer un check-in sans check-out (`realHours: 0`, `status: "NORMAL"`) et lancer le calcul de paie : `PayrollService` additionne `8h` à `totalWorkedHours`.
- **Correction recommandée :** Ne jamais créditer automatiquement `plannedHours || 8` pour un enregistrement incomplet (`!checkOut`) ou `FLAGGED` ; exclure ou signaler en anomalie bloquante de pré-paie tout pointage incomplet ; exploiter `lateMinutes` (et non `variance`) pour le calcul des retards. *(Note positive vérifiée : les cycles `LOCKED`/`SEALED`/`PAID` sont bien protégés contre les mutations ultérieures via `verifyPayrollPeriodsUnlockedInTransaction` côté serveur, sous réserve de corriger `P0-03` sur `deviceDate`.)*

#### P1-04 — Bouton « Masquer l'historique » cassé (ouvre la modale plein écran)
- **Fichier / Lignes :** `src/pages/employee/components/MyAttendanceSection.tsx:217-231`
- **Composant :** `MyAttendanceSection` (`button#btn-view-attendance-history`)
- **Cause technique :**
  ```tsx
  onClick={() => {
    setShowInlineHistory(prev => !prev);
    setShowHistoryModal(true);
  }}
  ```
  Le handler inverse `showInlineHistory` ET force **inconditionnellement** `setShowHistoryModal(true)`.
- **Conséquence fonctionnelle :** Lorsque l'employé clique sur « Masquer l'historique », le tableau inline disparaît et la modale plein écran « Historique de Présence » s'ouvre immédiatement à la place.
- **Scénario de reproduction :** Ouvrir `/dashboard?tab=employeeSpace` → onglet « Ma Présence » → cliquer sur « Masquer l'historique ». La modale plein écran s'ouvre.
- **Correction recommandée :** Séparer clairement deux actions : un bouton « Masquer / Afficher le tableau » (`setShowInlineHistory`) et un bouton « Plein écran / Exporter » (`setShowHistoryModal(true)`).

#### P1-05 — 4 abonnements Firestore concurrents sur la présence, sans `orderBy`, tronqués arbitrairement à 500 documents
- **Fichier / Lignes :** `src/hooks/useRepositories.ts:119-153`, `src/pages/employee/MyWorkspace.tsx:351-380`, `src/pages/employee/components/MyAttendanceSection.tsx:43-87`, `src/services/security/SubscriptionAccessControl.ts:28,92`
- **Cause technique :**
  1. Lorsqu'un `EMPLOYEE` ouvre « Ma Présence », **4 listeners `onSnapshot` simultanés** s'ouvrent : `useAttendanceRecords` sur `attendance_logs` + `attendance_records`, puis `MyWorkspace` sur `attendance_logs` (tenant-wide !), puis `MyAttendanceSection` sur `attendance_logs` (tenant-wide !).
  2. Pour les rôles `JUNIOR_TELLER`, `SENIOR_TELLER`, `TELLER`, `HEAD_TELLER`, `useRepositories.ts:124` ne filtre même pas par `employeeId` (condition stricte `identity?.role === "EMPLOYEE"`).
  3. **Aucune** de ces 4 requêtes n'inclut `orderBy("date", "desc")` (pourtant l'index composite `(business_id ASC, employeeId ASC, date DESC)` existe déjà dans `firestore.indexes.json:368-375` et `:350-357` !). Avec `limit(500)` sans tri, dès qu'une entreprise dépasse 500 pointages cumulés (ex. 25 employés × 20 jours = 1 mois !), **les pointages récents d'un employé disparaissent aléatoirement** des requêtes tenant-wide de `MyWorkspace` et `MyAttendanceSection` !
  4. `SubscriptionAccessControl.ts` ne référence pas `attendance_logs`, `workspace_attendance_logs` ni `employee_attendance_logs` dans `COLLECTION_PERMISSIONS`.
- **Conséquence fonctionnelle :** Surconsommation de quotas Firestore (×4 lectures), disparition silencieuse des pointages récents dans les entreprises >25 employés, et fuites de lectures inutiles.
- **Scénario de reproduction :** Dans un tenant contenant >500 documents `attendance_logs`, ouvrir « Ma Présence » : la requête `tenantQuery(collection(db, "attendance_logs"), bizId, limit(500))` sans `employeeId` ni `orderBy` retourne 500 documents arbitraires par ID et omet des pointages récents de l'employé.
- **Correction recommandée :** Supprimer les 2 listeners redondants de `MyWorkspace.tsx:351-380` et `MyAttendanceSection.tsx:43-87`, centraliser sur une source unique scopée par `(business_id, employeeId)` avec `orderBy("date", "desc")` et pagination serveur/période, et appliquer le filtre self à tous les rôles non-superviseurs dans `useAttendanceRecords`.

#### P1-06 — Synchronisation hors-ligne IndexedDB cassée (`TransactionInactiveError`) et non ordonnée
- **Fichier / Lignes :** `src/lib/offlineSync.ts:90-175`, `src/hooks/useQRScanner.ts:309-341, 478-508`
- **Fonction :** `syncAttendanceQueue`, `useQRScanner.processSecureScan`
- **Cause technique :**
  1. `syncAttendanceQueue:90-91` ouvre une transaction IndexedDB `const tx = idb.transaction('attendance_queue', 'readwrite')`, puis exécute des appels réseau `await AttendanceRepository.checkIn(...)` / `checkOut(...)` à l'intérieur de la boucle (`:117`, `:137`). Selon la spécification IndexedDB, toute transaction s'auto-clôture dès que la boucle d'événements quitte les microtasks IDB pour un `fetch()`. Les appels `await store.delete(record.id)` (`:154`) et `await store.put(record)` (`:170`) échouent alors avec `TransactionInactiveError`.
  2. Les entrées `allPending` ne sont pas triées par `localCreatedAt` : un `CHECK_OUT` peut être rejoué avant le `CHECK_IN` correspondant.
  3. En cas de `CHECK_OUT` hors-ligne, `useQRScanner.ts:479-482` calcule `out - in` sans support des shifts de nuit (`end < start` donne des **heures négatives** !).
- **Conséquence fonctionnelle :** Les pointages scannés hors-ligne ne sont jamais purgés de la file locale après synchronisation, provoquant des boucles d'erreurs toutes les 5 minutes, ou des pertes de sorties hors-ligne.
- **Scénario de reproduction :** Scanner un badge hors-ligne, reconnecter le réseau : `syncAttendanceQueue` exécute le `fetch` HTTP puis lève `TransactionInactiveError` lors de `store.delete`.
- **Correction recommandée :** Lire la file dans une transaction `readonly`, effectuer les appels HTTP hors transaction, puis ouvrir une transaction `readwrite` dédiée par mise à jour/suppression ; trier la file par `localCreatedAt ASC` ; sécuriser le calcul de durée overnight.

#### P1-07 — Absence totale de filtrage par période, rafraîchissement, état de chargement et gestion d'erreur dans `MyAttendanceSection`
- **Fichier / Lignes :** `src/pages/employee/components/MyAttendanceSection.tsx:38-88, 160-240`
- **Cause technique :** Aucun état `loading` ni `loadError` pour les données de présence ; les erreurs du listener Firestore (`:81-83`) ne font qu'un `console.warn` silencieux ; aucun filtre de période (aujourd'hui / semaine / mois / personnalisé) ni sélecteur de statut ; aucun bouton de rafraîchissement.
- **Conséquence fonctionnelle :** Si Firestore échoue (réseau coupé, quota, permissions), l'employé voit simplement `"Aucun pointage enregistré"` (faux négatif trompeur). Impossible pour un employé de vérifier ses heures du mois en cours ou de la quinzaine de paie en cours.
- **Correction recommandée :** Ajouter un sélecteur de période par défaut sur le mois en cours (avec options Semaine / Mois / Quinzaine / Tout / Personnalisé), un filtre par statut, un indicateur de chargement, un bandeau d'erreur explicite avec bouton « Réessayer » et un bouton d'actualisation.

#### P1-08 — Incohérence KPI « Assiduité Mois » (`MetricsCards`) et fausse alerte `⚠️ ALERTE` en début de mois
- **Fichier / Lignes :** `src/pages/employee/MyWorkspace.tsx:673-707, 744-767`, `src/domains/analytics/services/AnalyticsEngine.ts:2754-2762, 2802`, `src/pages/employee/components/MetricsCards.tsx:141-168`
- **Cause technique :** `MyWorkspace` passe `[monthStartDate, monthEndDate]` (du 1er au dernier jour du mois) à `AnalyticsEngine.generateSnapshot`, qui divise les heures travaillées jusqu'à aujourd'hui par `mustWorkHours` de **tout le mois** (`empWDays * dailyHours`). De plus, si le mois en cours a 0 pointage, `MyWorkspace:685-702` bascule silencieusement sur le dernier mois historique alors que le titre de la carte dit `PRÉSENCE (MOIS EN COURS)`.
- **Conséquence fonctionnelle :** Le 3 du mois, un employé parfaitement assidu (24h sur 3 jours) se voit afficher `14% assiduité mois` et un badge rouge **`⚠️ ALERTE`** (`underperformanceSignal = true` car `< 80%`). Les heures affichées sur Dashboard (1 mois) contredisent aussi les totaux de « Ma Présence » (toutes périodes).
- **Correction recommandée :** Borner `evalEndDate` à `min(monthEndDate, todayStr)` pour le calcul d'assiduité mois-en-cours (MTD), afficher explicitement la période évaluée si fallback historique, et synchroniser la période par défaut entre Dashboard et « Ma Présence ».

#### P1-09 — Incompatibilité des rôles `ACCOUNTANT` / `AUDITOR` et profils sans `operational_profile`
- **Fichier / Lignes :** `src/domains/attendance/AttendanceAuthorizationService.ts:544-559`, `firestore.rules:562`, `src/pages/employee/MyWorkspace.tsx:279-305, 1024`, `src/domains/rbac/operationalProfilePolicy.ts`
- **Cause technique :**
  1. `AttendanceAuthorizationService.ts:544-559` et `firestore.rules:562` interdisent **toute** mutation de présence (y compris le **self check-in/out** et la soumission de justification) aux rôles `ACCOUNTANT` et `AUDITOR`. Si un comptable est salarié de l'entreprise, son pointage QR échoue en `403 FORBIDDEN_ATTENDANCE_ROLE`, tandis que son onglet « Ma Présence » affiche néanmoins le bouton « Justifier » (qui échoue en `permission-denied`).
  2. Concernant `operational_profile` : contrairement à `MySalesAndExpensesSection`, le module Présence (`ServerAttendanceService`, `AttendanceAuthorizationService`, `MyAttendanceSection`) ne consulte pas `operational_profile` (les permissions de présence dépendent uniquement du rôle RBAC). En revanche, un `EMPLOYEE` dont le document `employees` n'est pas trouvé retombe silencieusement sur un objet synthétique (`MyWorkspace.tsx:284-304`, `id: curUid || "emp_owner_self"`, `position: "Membre de la Direction"`, `branchId: ""`) sans avertissement d'erreur de liaison RH.
  3. Les rôles `EMPLOYEE`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `TELLER` n'ont pas le bouton Pointer dans `WelcomeBanner` (`MyWorkspace.tsx:1024` : `showClockIn={isSupervisorOrManager}`), alors que `AttendanceAuthorizationService` les autorise au self check-in/out — incohérence non documentée côté UI (si le pointage web est volontairement interdit au profit du kiosque QR, aucun message ne l'explique dans « Ma Présence »).
- **Correction recommandée :** Clarifier la politique self-attendance pour `ACCOUNTANT` (autoriser le self check-in/out tout en interdisant le pointage de tiers, et garder `AUDITOR` strictement en lecture seule en masquant les boutons d'action en UI) ; afficher un état explicite si la fiche RH `employees` de l'utilisateur est introuvable ou non liée ; ajouter un bandeau explicatif dans « Ma Présence » lorsque le pointage s'effectue exclusivement par badge QR.

#### P1-10 — Clôture `MyWorkspace.handleClockIn` sans `idempotencyKey`, fallback `BRANCH-001` codé en dur et fabrication d'heures en cas de réponse partielle
- **Fichier / Lignes :** `src/pages/employee/MyWorkspace.tsx:894-988`
- **Cause technique :**
  1. `handleClockIn` ne transmet **aucune** `idempotencyKey` à `AttendanceRepository.checkIn` / `checkOut` (`:918`, `:954`) — un double-clic ou retry réseau sur latence ne bénéficie pas de l'idempotence serveur.
  2. Si `resolvedEmployee.branchId` est vide, il envoie `"BRANCH-001"` en dur (`:921`, `:935`) au lieu de laisser le serveur résoudre la succursale canonique.
  3. Au check-out (`:965-967`), si `session?.totalMinutes` est absent ou `0`, il substitue `todayRecord.plannedHours || 0` (fabriquant 8h en état optimiste !).
  4. Le même fallback `8` existe dans `useQRScanner.ts:560` (`session.totalMinutes ? ... : 8`).
- **Correction recommandée :** Générer une `idempotencyKey` déterministe par action/tentative (`web_ci_${empId}_${todayStr}_${attemptId}`), supprimer `"BRANCH-001"` et les fallbacks `8` optimistes, et utiliser les valeurs retournées par `session`/`record` du serveur.

---

### 🟡 P2 — MOYENS (Données Trompeuses, Badges QR, Fuseaux, Clés React, Rules Client)

#### P2-01 — Données factices / codées en dur dans l'Espace Employé liées à la présence et au badge
- **Fichier / Lignes :** `src/pages/employee/MyWorkspace.tsx:1152-1170`, `src/pages/employee/components/InteractiveQrBadge.tsx:211`
- **Cause technique :**
  1. `MyWorkspace.tsx:1167-1168` affiche en dur **`Prochain Shift : DEMAIN | 08:00 — 17:00`** pour tous les utilisateurs, même le week-end, les jours fériés ou sans aucun shift dans `myShifts`.
  2. `InteractiveQrBadge.tsx:211` affiche en dur **`Expire: 2027`** au lieu de formater `badge.expiresAt`.
- **Conséquence fonctionnelle :** Informations fausses affichées à l'employé, érodant la confiance dans le portail.
- **Correction recommandée :** Calculer le prochain shift depuis `myShifts` (ou afficher « Aucun shift planifié ») et formater réellement `badge.expiresAt`.

#### P2-02 — États de badge `PENDING`, `REVOKED` et `EXPIRED` masqués comme « NON ÉMIS » dans l'Espace Employé
- **Fichier / Lignes :** `src/pages/employee/MyWorkspace.tsx:434-456, 489`, `src/pages/employee/components/MyBadgeSection.tsx`
- **Cause technique :** `MyWorkspace` filtre `employeeBadges` strictement par `isStrictActiveBadge(b)` (uniquement `ACTIVE` et non expiré). Si le badge de l'employé est `PENDING` (en attente d'activation), `REVOKED` (révoqué pour perte/rotation) ou `EXPIRED`, `activeBadge` vaut `undefined` et l'UI affiche un état générique sans indiquer la raison ni l'action attendue.
- **Correction recommandée :** Distinguer visuellement `ACTIVE`, `PENDING` (« En attente d'activation par un manager »), `REVOKED` (« Badge révoqué — contactez les RH »), `EXPIRED` (« Badge expiré ») et « Aucun badge émis ».

#### P2-03 — Écriture client automatique dans `AttendanceRepository.getRules` bloquée pour les employés
- **Fichier / Lignes :** `src/repositories/AttendanceRepository.ts:554-576`, `firestore.rules:2168-2171`
- **Cause technique :** Si le document `attendance_rules/{businessId}` n'existe pas encore, `getRules()` exécute automatiquement `await setDoc(docRef, defaultRules)` depuis le client. Or `firestore.rules:2170` restreint l'écriture à `isTenantAdminOrManager(businessId)`. Tout appel par un `EMPLOYEE` échoue avec `permission-denied` au lieu de retourner les valeurs par défaut en lecture seule.
- **Correction recommandée :** Retourner `defaultRules` en mémoire sans écriture implicite dans `getRules`, et réserver la persistance à un endpoint admin ou à `saveRules`.

#### P2-04 — Bug fuseau horaire UTC sur `RecentClockIns.tsx` + absence d'indication overnight dans `MyAttendanceSection`
- **Fichier / Lignes :** `src/pages/employee/components/RecentClockIns.tsx:79`, `src/pages/employee/components/MyAttendanceSection.tsx:266-318`
- **Cause technique :**
  1. `RecentClockIns.tsx:79` appelle `new Date(r.date).toLocaleDateString()` sur une chaîne `YYYY-MM-DD`, interprétée comme minuit UTC — en Haïti (`America/Port-au-Prince`, UTC-5), la date s'affiche **la veille** (`-1 jour`).
  2. `MyAttendanceSection` affiche `record.date` brut (`2026-04-02`) sans formatage localisé ni indication `checkOutDate` / badge « Nuit (+1j) » lorsque `isOvernightShift` est vrai (pourtant calculé par `manualOverrideCalculator.ts:476-478`).
- **Correction recommandée :** Formater les `YYYY-MM-DD` sans décalage UTC (parsing local `year, month-1, day` ou helper `formatDateOnlyFR`) et afficher un marqueur clair sur les shifts de nuit (`+1j`) et sur les pointages modifiés manuellement (`overrideReason`, `method`).

#### P2-05 — Matching fragile par nom/email dans `findEmployeeByQrPayload` et clés React par index
- **Fichier / Lignes :** `src/lib/attendanceSSOT.ts:125-150`, `src/pages/employee/components/MyAttendanceSection.tsx:277, 386`
- **Cause technique :**
  1. `findEmployeeByQrPayload` (`attendanceSSOT.ts:125-150`) effectue une recherche permissive incluant `name`, `email`, `id` ; bien que `verifyScannedBadgeSecurity` exige ensuite une signature valide, ce matching par nom peut provoquer des collisions d'homonymes avant rejet.
  2. `MyAttendanceSection.tsx:277` et `:386` utilisent `key={i}` (index de tableau) au lieu de `record.id`, ce qui peut provoquer des glitches de rendu lors des mises à jour temps réel.
- **Correction recommandée :** Résoudre strictement par `badge_id` / `employee_id` canonique pour les QR structurés et remplacer `key={i}` par `key={record.id || `${record.date}-${i}`}`.

---

### 🔵 P3 — MINEURS (Polissage UX, Cohérence Linguistique, Maintenance)

#### P3-01 — Coquilles, franglais et informations opérationnelles absentes dans l'UI
- **Fichier / Lignes :** `src/pages/employee/MyWorkspace.tsx:1017`, `src/pages/employee/components/WelcomeBanner.tsx:82`, `src/pages/employee/components/MyAttendanceSection.tsx:4, 107, 113, 250-320`
- **Détails :**
  - Coquille `"RÉFÉRANCE EMPLOYE"` (`MyWorkspace.tsx:1017`) au lieu de `"RÉFÉRENCE EMPLOYÉ"`.
  - `"Synchronization..."` en anglais (`WelcomeBanner.tsx:82`) au lieu de `"Synchronisation..."`.
  - Imports et variables morts dans `MyAttendanceSection.tsx` (`query`, `onSnapshot`, `orderBy`, `where` ligne 4 ; `empName` ligne 107 ; `rName` ligne 113 ; `normalCount` ligne 129 jamais affiché).
  - La colonne « Mode » (QR vs Manuel vs Dérogation), les minutes de retard (`lateMinutes`) et les notes de dérogation (`overrideReason`) ne sont pas visibles dans le tableau « Ma Présence ».
- **Correction recommandée :** Corriger les libellés français, nettoyer les variables/imports inutilisés et enrichir le détail de ligne (mode de pointage, retard en minutes, statut de justificatif).

---

## 5. Synthèse des Contrôles Spécifiques (Phases 3, 4, 5, 6, 7)

### Phase 3 — Identité & Autorisations
- **Backend `/api/attendance/*` (`ServerAttendanceService.resolveTrustedActor`, `:404-572`) :** Résolution solide depuis `users/{uid}` + `employees` (rejet des conflits `tokenBiz !== docBiz`, rejet `tokenRole !== docRole`, anti-spoofing `actorId`/`role`/`businessId`, vérification `isEntityInactive`, protection hiérarchique contre override d'un `OWNER`/`SUPER_ADMIN` par un `MANAGER`/`SUPERVISOR`).
- **Failles identifiées :** (a) `firestore.rules` ne réplique pas l'isolation individuelle en lecture (`P0-01`, `P0-02`) ; (b) `ACCOUNTANT` bloqué en self-attendance/justification (`P1-09`) ; (c) `MyWorkspace` synthétise un faux profil `emp_owner_self` si la fiche `employees` est absente (`P1-09`).

### Phase 4 — Smart Attendance & Badges QR
- **Points solides :** Cycle de vie `PENDING -> ACTIVE -> REVOKED` atomique dans `BadgeAdminService`, unicité d'un seul badge actif par employé, révocation automatique des anciens badges à la rotation, vérification de `status === "ACTIVE"`, `expiresAt`, `qrPayloadHash` (comparaison temps constant `crypto.timingSafeEqual`) côté serveur (`ServerAttendanceService.verifyBadgeIfProvided:667-949`).
- **Failles identifiées :** (a) fuite en clair des `qrPayload`/`signature` de tous les employés via `firestore.rules` + `useEmployeeBadges` (`P0-02`) ; (b) absence de HMAC lié à une clé secrète serveur non exposée ; (c) falsification `overrideTimestamp`/`deviceDate`/`deviceTime` (`P0-03`) ; (d) file hors-ligne `offlineSync.ts` cassée par `TransactionInactiveError` (`P1-06`).

### Phase 5 — Cohérence Données & Calculs
- **Divergence entre 4 moteurs :** `ServerAttendanceService` (toujours `NORMAL`, pas de pauses ni retards) ≠ `MyAttendanceSection` (`planned || 8`, `checkOut ? 8 : 0`, shift en cours = `-8h` anomalie) ≠ `AnalyticsEngine` (assiduité divisée par le mois entier créant une fausse alerte début de mois, `lates` à `0%`) ≠ `PayrollService` (crédite `8h` si `realHours === 0` et `status !== "ABSENT"`).
- **Verrouillage Paie :** Bien implémenté en transaction dans `ServerAttendanceService.verifyPayrollPeriodsUnlockedInTransaction` (`423 PAYROLL_PERIOD_LOCKED`), fail-closed sur troncature (`>100` cycles) et indisponibilité DB (`503`), mais contournable au check-in tant que `deviceDate` client est accepté (`P0-03`).

### Phase 6 — Audit Backend, Firestore & Index
- **Index vérifiés dans `firestore.indexes.json` :**
  - `attendance_logs` : `(business_id, date DESC)` (`:20-25`), `(business_id, employeeId, clockIn DESC)` (`:175-182`), `(business_id, status, date DESC)` (`:333-340`), `(business_id, employeeId, date DESC)` (`:368-375`).
  - `attendance_records` : `(business_id, date DESC)` (`:342-348`), `(business_id, employeeId, date DESC)` (`:350-357`).
  - **Index manquants pour future remédiation :** aucun index composite sur `attendance_justifications` (`(business_id, employeeId, createdAt DESC)`) ni sur `employee_badges` (`(business_id, employeeId, status)` — utilisé dans `BadgeAdminService.ts:615-620` et `BadgeRepository.ts:38-43` !).

---

## 6. Résultats des Tests Exécutés (Phase 8)

### Commande exécutée (non destructive)
```bash
npx vitest run --silent=true \
  src/tests/unit/security/AttendanceP02SecurityRemediation.test.ts \
  src/tests/unit/security/AttendanceP0RbacRemediation.test.ts \
  src/tests/unit/security/ManualAttendanceOverrideP0.test.ts \
  src/tests/unit/security/ManualAttendanceOverrideFinalGate.test.ts \
  src/tests/unit/security/P025FirestoreFinancialRules.test.ts \
  src/tests/unit/security/P026FunctionalRulesReadiness.test.ts \
  src/tests/unit/security/PhaseD4B24RulesHardening.test.ts \
  src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts \
  src/tests/unit/staff/BadgeLifecycleAndScanner.test.ts \
  src/tests/unit/staff/LeaveRequestAndBadgeDownload.test.ts \
  src/tests/unit/employee/MetricsCardsWorkspaceSync.test.tsx \
  src/tests/unit/dateNormalization.test.ts \
  src/tests/unit/ShiftLock.test.ts
```

### Résultats exacts
| Suite de tests | Tests | Statut | Durée | Portée réelle |
|---|---:|---|---:|---|
| `src/tests/unit/security/AttendanceP02SecurityRemediation.test.ts` | 19 | PASS | 410 ms | Tests unitaires/mockés serveur présence (Admin DB in-memory) |
| `src/tests/unit/security/AttendanceP0RbacRemediation.test.ts` | 23 | PASS | 439 ms | Matrice RBAC présence & endpoints Express mockés |
| `src/tests/unit/security/ManualAttendanceOverrideP0.test.ts` | 20 | PASS | 364 ms | Overrides manuels, verrouillage paie, recherche employés |
| `src/tests/unit/security/ManualAttendanceOverrideFinalGate.test.ts` | 17 | PASS | 406 ms | Calculateur override, conflits concurrence, overnight |
| `src/tests/unit/security/P025FirestoreFinancialRules.test.ts` | 5 | PASS | 10 ms | Analyse **statique** (regex/texte) de `firestore.rules` |
| `src/tests/unit/security/P026FunctionalRulesReadiness.test.ts` | 5 | PASS | 14 ms | Analyse **statique** de `firestore.rules` |
| `src/tests/unit/security/PhaseD4B24RulesHardening.test.ts` | 15 | PASS | 24 ms | Analyse **statique** de `firestore.rules` |
| `src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts` | 13 | PASS | 200 ms | Cycle de vie badges & `POST /api/attendance/check-in` mocké |
| `src/tests/unit/staff/BadgeLifecycleAndScanner.test.ts` | 4 | PASS | 44 ms | `BadgeRepository` & validation scanner client |
| `src/tests/unit/staff/LeaveRequestAndBadgeDownload.test.ts` | 6 | PASS | 74 ms | Congés & téléchargement badge |
| `src/tests/unit/employee/MetricsCardsWorkspaceSync.test.tsx` | 6 | PASS | 157 ms | Synchronisation Carte 1 & Carte 2 dans `MyWorkspace` |
| `src/tests/unit/dateNormalization.test.ts` | 13 | PASS | 19 ms | Normalisation dates `toDateOnly` |
| `src/tests/unit/ShiftLock.test.ts` | 4 | PASS | 11 ms | Verrouillage shifts |
| **TOTAL** | **150** | **150 PASS / 0 FAIL** | **19.47 s** | **Tests unitaires & mockés uniquement** |

**Avertissement critique d'interprétation :** Ces 150 tests verts ne couvrent **aucun** des défauts P0/P1 mis en évidence par cet audit (`MyAttendanceSection.tsx` a **0 test**, `offlineSync.ts` a **0 test**, aucun test ne vérifie la falsification `overrideTimestamp`/`deviceDate` par un `EMPLOYEE`, ni la fuite en lecture de `attendance_logs`/`employee_badges`/`attendance_justifications` dans `firestore.rules`).

---

## 7. Tests Non Exécutés et Limites de l'Audit

1. **Tests d'émulateur Firestore Rules (`@firebase/rules-unit-testing`) non exécutés :** `which java` retourne `JAVA_NOT_FOUND` dans cet environnement. Il est impossible de démarrer l'émulateur Firestore localement pour exécuter une validation runtime des règles de sécurité. Les constats sur `firestore.rules` reposent sur une revue complète ligne par ligne du fichier source, qui devra obligatoirement être confirmée en CI avec l'émulateur Firestore après remédiation.
2. **Tests E2E navigateur réel non exécutés :** Aucune session authentifiée contre un projet Firebase réel n'a été ouverte (respect strict du mode READ-ONLY et de la non-altération de la production).
3. **Tests d'index Firestore réels non exécutés :** La présence des index composites a été auditée statiquement dans `firestore.indexes.json` ; leur état de déploiement sur le projet Firebase cible n'est pas vérifiable hors ligne.
4. **Tests de charge / concurrence réelle sur IndexedDB navigateur :** L'analyse de `TransactionInactiveError` dans `src/lib/offlineSync.ts:90-174` repose sur l'inspection du code et la spécification W3C IndexedDB (auto-commit de transaction sur suspension asynchrone externe).

---

## 8. Risques de Régression à Anticiper lors de la Remédiation

1. **Durcissement de `firestore.rules` sur `attendance_*` et `employee_badges` (`P0-01`, `P0-02`) :**
   - **Risque élevé :** Restreindre `allow list` sur `attendance_logs` / `employee_badges` avant de corriger **toutes** les requêtes client (`MyWorkspace.tsx:360`, `MyAttendanceSection.tsx:54`, `useRepositories.ts:124,501`) provoquera des erreurs `permission-denied` immédiates en production pour les rôles `EMPLOYEE`, `TELLER`, `JUNIOR_TELLER`, `SENIOR_TELLER` et pour le kiosque QR (`useQRScanner` lit `employeeBadges` en local).
   - **Mitigation :** Mettre à jour les requêtes client + introduire les endpoints serveur (ou filtres stricts `where("employeeId", "==", selfEmpId)`) **avant ou conjointement** au déploiement des règles, et vérifier le fonctionnement du kiosque QR pour les managers/superviseurs autorisés.
2. **Suppression de `overrideTimestamp`/`deviceDate`/`deviceTime` client (`P0-03`) :**
   - **Risque moyen :** Peut casser des tests unitaires existants qui passent `overrideTimestamp` en mode test ou le flux `offlineSync.ts`.
   - **Mitigation :** Conserver un contrat explicite pour la synchronisation hors-ligne autorisée (avec flag d'audit et bornage temporel) et utiliser l'horloge serveur + fuseau `attendance_rules.timezone` par défaut.
3. **Correction du calcul `PayrollService.ts:431` (`P1-03`) :**
   - **Risque élevé :** Des entreprises s'appuyant implicitement sur le fallback `8h` pour des salariés sans check-out verront baisser les heures calculées sur les cycles futurs non verrouillés.
   - **Mitigation :** Ne jamais toucher aux cycles `SEALED`/`LOCKED`/`PAID` ; exposer clairement les pointages incomplets dans l'écran de contrôle pré-paie avant génération.
4. **Index Firestore (`firestore.indexes.json`) :**
   - L'ajout de `orderBy("date", "desc")` sur les requêtes scopées `(business_id, employeeId)` est déjà couvert pour `attendance_logs` et `attendance_records`, mais les nouvelles requêtes sur `attendance_justifications` et `employee_badges` nécessiteront leurs index composites déployés avant activation en production.

---

## 9. Ordre de Remédiation Recommandé

1. **Lot 1 — Sécurité & Isolation Données (P0) :**
   - Supprimer la confiance client sur `overrideTimestamp`/`deviceDate`/`deviceTime` dans `attendanceRoutes.ts` & `ServerAttendanceService.ts` (`P0-03`).
   - Migrer la soumission de justificatifs vers un endpoint serveur `POST /api/attendance/justifications` + lecture scopée (`P0-04`).
   - Corriger les requêtes client (`useRepositories.ts`, `MyWorkspace.tsx`, `MyAttendanceSection.tsx`, `BadgeAdminService.ts`) pour supprimer les scans tenant-wide des `EMPLOYEE`/`TELLER`, ajouter `firebase_uid` sur `employee_badges`, puis durcir `firestore.rules` sur `attendance_*`, `attendance_justifications` et `employee_badges` (`P0-01`, `P0-02`) et ajouter les index composites manquants.
2. **Lot 2 — Exactitude Métier, Calculs & Intégrité Paie (P1) :**
   - Calculer réellement `plannedHours`, `lateMinutes`, `overtimeMinutes`, déduction de pauses et `status` (`NORMAL`/`LATE`/`OVERTIME`/`FLAGGED`) dans `ServerAttendanceService.checkInWithAdmin`/`checkOutWithAdmin` (`P1-01`).
   - Corriger `MyAttendanceSection.tsx` et `attendanceSSOT.ts` (suppression des fallbacks `|| 8` et `checkOut ? 8 : 0`, gestion propre des shifts en cours vs incomplets vs `ABSENT`/`EXCUSED`) (`P1-02`).
   - Corriger `PayrollService.ts:423-441` pour ne plus payer `8h` sur pointage incomplet ou `EXCUSED` et utiliser `lateMinutes` (`P1-03`).
   - Aligner `MyWorkspace.tsx` + `AnalyticsEngine.ts` sur l'assiduité mois-en-cours (MTD) sans fausse alerte début de mois (`P1-08`), clarifier les droits `ACCOUNTANT`/`AUDITOR` (`P1-09`), et ajouter `idempotencyKey` dans `MyWorkspace.handleClockIn` (`P1-10`).
3. **Lot 3 — Fiabilité UI, Mode Hors-Ligne & Finitions (P1/P2/P3) :**
   - Corriger le bouton « Masquer l'historique » (`P1-04`), ajouter filtres de période/statut, rafraîchissement, états de chargement/erreur et suivi des justificatifs dans `MyAttendanceSection` (`P1-07`).
   - Corriger la transaction IndexedDB et le tri chronologique dans `offlineSync.ts` (`P1-06`).
   - Remplacer les valeurs codées en dur (`DEMAIN 08:00 — 17:00`, `Expire: 2027`), distinguer `PENDING`/`REVOKED`/`EXPIRED` sur les badges, corriger le bug UTC `RecentClockIns.tsx` et `AttendanceRepository.getRules`, et nettoyer les libellés FR (`P2-01` à `P3-01`).
4. **Lot 4 — Validation & Non-Régression :**
   - Ajouter des tests unitaires dédiés à `MyAttendanceSection`, au spoofing `overrideTimestamp`/`deviceDate`, aux justificatifs serveur, à `offlineSync.ts`, et exécuter les tests `@firebase/rules-unit-testing` sur émulateur Firestore en CI (environnement doté de Java).

---

## 10. Liste des Fichiers à Modifier lors de la Remédiation Future

| Fichier | Priorité | Nature des modifications prévues |
|---|---|---|
| `firestore.rules` | P0 | Scoper les lectures `attendance_*`, `attendance_justifications`, `employee_badges` (self ou rôles autorisés) ; verrouiller les écritures client sur `employee_badges` et `attendance_justifications` ; fermer `attendance_idempotency`. |
| `firestore.indexes.json` | P0 / P1 | Ajouter les index composites manquants pour `attendance_justifications` et `employee_badges`. |
| `src/routes/attendanceRoutes.ts` | P0 | Filtrer strictement les payloads `check-in`/`check-out` (retirer `overrideTimestamp` libre) ; ajouter `POST /api/attendance/justifications` et `GET /api/attendance/my-justifications`. |
| `src/domains/attendance/ServerAttendanceService.ts` | P0 / P1 | Horloge & fuseau serveur autoritaires sur `checkInWithAdmin`/`checkOutWithAdmin` ; calcul réel `plannedHours`, `status`, `lateMinutes`, pauses, `FLAGGED` propagé à `attendance_logs`/`attendance_records` ; service serveur pour justificatifs. |
| `src/domains/staff/services/BadgeAdminService.ts` | P0 | Persister `firebase_uid` sur `employee_badges` ; migrer la vérification de signature vers un HMAC signé côté serveur non exposé en clair aux autres employés. |
| `src/domains/attendance/AttendanceAuthorizationService.ts` | P1 | Clarifier le self check-in/out pour `ACCOUNTANT` (tout en maintenant le blocage tiers et la lecture seule stricte `AUDITOR`). |
| `src/hooks/useRepositories.ts` | P0 / P1 | Scoper `useAttendanceRecords` par `employeeId` + `orderBy("date", "desc")` pour tous les rôles non-superviseurs ; scoper `useEmployeeBadges` à l'employé connecté pour les non-gestionnaires/non-kiosque. |
| `src/services/security/SubscriptionAccessControl.ts` | P1 | Ajouter `attendance_logs` et `employee_badges` à `COLLECTION_PERMISSIONS`. |
| `src/pages/employee/MyWorkspace.tsx` | P0 / P1 / P2 | Supprimer le listener `attendance_logs` tenant-wide dupliqué ; passer `idempotencyKey` et supprimer `"BRANCH-001"` / fallback `8h` dans `handleClockIn` ; borner `evalEndDate` à aujourd'hui (MTD) ; remplacer le shift codé en dur `"DEMAIN 08:00 — 17:00"` ; exposer l'état exact du badge (`PENDING`/`REVOKED`/`EXPIRED`) ; corriger `"RÉFÉRANCE"`. |
| `src/pages/employee/components/MyAttendanceSection.tsx` | P1 / P2 / P3 | Supprimer le listener tenant-wide dupliqué ; corriger le bouton « Masquer l'historique » ; ajouter filtres de période/statut, refresh, états loading/error ; corriger calculs & statuts (`EN COURS`, `INCOMPLET`, `ABSENT`, `EXCUSED`, `FLAGGED`) ; passer les justificatifs par l'API serveur et afficher leur statut ; remplacer `key={i}`. |
| `src/lib/attendanceSSOT.ts` | P1 / P2 | Autoriser `plannedHours === 0` dans `calculateAttendanceVariance` ; resserrer `findEmployeeByQrPayload`. |
| `src/services/payroll/PayrollService.ts` | P1 | Ne plus créditer `8h` sur pointage incomplet (`!checkOut`) / `FLAGGED` / `EXCUSED` ; utiliser `lateMinutes` ; lire/fusionner sans troncature arbitraire. |
| `src/repositories/AttendanceRepository.ts` | P0 / P2 | Router `submitJustification` vers l'API serveur ; supprimer l'écriture client implicite `setDoc` dans `getRules`. |
| `src/lib/offlineSync.ts` | P1 | Séparer lecture IDB / appels HTTP / écriture IDB (corriger `TransactionInactiveError`) et trier la file par `localCreatedAt`. |
| `src/hooks/useQRScanner.ts` | P1 | Supprimer le fallback `8h` (`:560`), corriger le calcul overnight hors-ligne (`:479-482`). |
| `src/pages/employee/components/InteractiveQrBadge.tsx` | P2 | Afficher la vraie date `badge.expiresAt` au lieu de `"Expire: 2027"`. |
| `src/pages/employee/components/RecentClockIns.tsx` | P2 | Corriger le parsing UTC `new Date(r.date)` qui décale les dates de `-1 jour`. |
| `src/pages/employee/components/WelcomeBanner.tsx` | P3 | Corriger `"Synchronization..."` en `"Synchronisation..."`. |
| `src/tests/unit/**` (nouveaux tests) | P0 / P1 | Ajouter tests dédiés `MyAttendanceSection`, anti-spoofing timestamp/date, justificatifs serveur, `offlineSync`, et tests émulateur `firestore.rules` (CI). |
