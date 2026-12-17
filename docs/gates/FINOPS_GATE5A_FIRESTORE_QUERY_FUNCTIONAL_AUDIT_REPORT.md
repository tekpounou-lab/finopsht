# FINOPS ERP — GATE 5A : READ-ONLY FUNCTIONAL AUDIT OF FIRESTORE QUERIES

## 1. Verdict global

**Verdict :** `GATE 5A PARTIAL — AUDIT COMPLETED, ISSUES IDENTIFIED`

L'audit technique READ-ONLY des requêtes Firestore, des filtres de dates/périodes, de la cohérence des 43 index composites Production, de l'isolation multi-tenant et des tests unitaires isolés (71/71 PASS) est terminé. Les parcours couverts par les 43 index déployés (`payroll_cycles`, `ledger_transactions` mono-dimension, `attendance_logs` par `date`, `leave_requests`, `employees`, `invitations`, `audit_logs`, `events`, `workflow_*`) sont cohérents, **mais 10 anomalies vérifiées (4 HIGH, 5 MEDIUM, 1 LOW)** ont été identifiées dans le code source (index composites manquants sur plusieurs collections secondaires et sur `attendance_logs` par `employeeId+date`, troncature `limit` avant tri/filtrage date, incohérences fuseau horaire UTC/local/Haïti, et cas limites paie/GL).

**Confirmation stricte READ-ONLY :** Aucun fichier applicatif, aucune configuration, aucune règle Firestore, aucun index, aucune donnée Production et aucun état Git n'ont été modifiés.

---

## 2. SHA et état du dépôt (Gate A)

| Paramètre | Valeur vérifiée |
|---|---|
| Horodatage de l'audit | `2026-12-14T22:46:39-05:00` |
| Dépôt local | `C:\Users\yjanvier\Documents\finopsht\finopsht` |
| Branche | `main` |
| Remote `origin` | `https://github.com/tekpounou-lab/finopsht.git` |
| SHA local (`HEAD`) | `d7408d11a87592a98c3a417bf7167fc1c1e084d7` |
| SHA distant (`origin/main`) | `d7408d11a87592a98c3a417bf7167fc1c1e084d7` (`HEAD == origin/main`) |
| Fichiers modifiés / stagés | `0` modifié, `0` stagé |
| `firebase.json` | `database = ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`, `indexes = firestore.indexes.json` |
| `firestore.indexes.json` | `43` définitions composites, `43` uniques, `0` doublon |
| Rapport Gate 4C2B-R2C | Présent et cohérent (`43/43 READY`, `0 CREATING`, `0 ERROR`) |

---

## 3. Environnement examiné

- **Projet Firebase de référence :** `finopsht` (`Project Number: 231531725507`, compte `tekpounou@gmail.com`).
- **Base Firestore :** `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`.
- **Périmètre code analysé :** `112` fichiers contenant des requêtes Firestore (`src/`, `server.ts`), dont `48` occurrences de `orderBy()` ou opérateurs de plage/`in`/`array-contains`, plus les moteurs de normalisation de dates, filtres exécutifs, paie, présences, grand livre et congés.

---

## 4. Méthodologie

1. **Gate A :** Vérification Git, `firebase.json`, `firestore.indexes.json` et rapport Gate 4C2B-R2C.
2. **Gate B :** Extraction statique systématique de tous les fichiers exécutant `query()`, `where()`, `orderBy()`, `limit()`, `startAfter()` (Client SDK et Admin SDK), puis inspection directe des fichiers clés.
3. **Gate C :** Audit ligne par ligne de `src/utils/dateNormalization.ts`, `src/utils/dateUtils.ts`, `src/lib/payrollPostingDate.ts`, `src/contexts/FilterContext.tsx`, `src/contexts/AnalyticsFilterContext.tsx`, `src/domains/analytics/context/ExecutiveFilterContext.tsx` et `src/services/cfo/LedgerFilterEngine.ts`.
4. **Gate D :** Comparaison exacte champ par champ (collection, scope, ordre, direction) de chaque requête multi-contraintes face aux `43` index de `firestore.indexes.json` (tous `READY` en Production au Gate 4C2B-R2C).
5. **Gate E :** Analyse multi-tenant (`business_id` vs `businessId`, `branch_id` vs `branchId`, `employee_id` vs `employeeId`, filtrage client fail-open, troncatures avant agrégation).
6. **Gate F :** Exécution isolée en lecture seule de `8` suites Vitest (`71` tests) vérifiées sans écriture Production.

---

## 5. Inventaire des requêtes principales & 6. Cartographie Requête → Index (Gates B & D)

| # | Module | Fichier & lignes | Collection | `where()` | `orderBy()` | Pagination / Limit | Classification | Index correspondant (Production `READY`) |
|---|---|---|---|---|---|---|---|---|
| 1 | Payroll | `src/services/payroll/PayrollLockService.ts:338-343` | `payroll_cycles` | `business_id ==`, `status in` | — | `limit(101)` (sentinelle) | **COVERED** | `CICAgJiH2JAK` (`business_id ASC, status ASC`) |
| 2 | Payroll | `src/services/payroll/PayrollLockService.ts:338-343` | `payroll_cycles` | `businessId ==`, `status in` | — | `limit(101)` (sentinelle) | **COVERED** | `CICAgLiIkYMK` (`businessId ASC, status ASC`) |
| 3 | Payroll | `src/domains/attendance/ServerAttendanceService.ts:219-223` | `payroll_cycles` | `business_id` / `businessId ==`, `status in` | — | Admin SDK | **COVERED** | `CICAgJiH2JAK` & `CICAgLiIkYMK` |
| 4 | Payroll | `src/services/query/PayrollQueryService.ts:24-33` | `payroll_cycles` | `business_id ==`, `status ==` (opt.) | — | `limit(options.limitTo)` | **COVERED** | `CICAgJiH2JAK` (`business_id ASC, status ASC`) |
| 5 | Payroll | `src/repositories/PayrollRepository.ts:306-316, 554-564` | `payroll_records` | `business_id ==`, `cycleId` / `payroll_cycle_id ==` | — | — | **NO COMPOSITE INDEX REQUIRED** | Égalités seules (`==`) |
| 6 | Payroll | `src/services/payroll/PayrollService.ts:199-217` | `salary_advances`, `attendance_records`, `ledger_transactions` | `business_id ==` | — | `limit(500)` | **NO COMPOSITE INDEX REQUIRED** | Mono-champ `business_id` |
| 7 | Attendance | `src/hooks/useRealtimeEnterpriseSync.ts:66-70` | `attendance_logs` | `business_id ==` | `date desc` | `limit(3000)` | **COVERED** | `CICAgJim14AK` (`business_id ASC, date DESC`) |
| 8 | Attendance | `src/domains/analytics/repositories/AnalyticsRepository.ts:147-156` | `attendance_logs` | `business_id ==` | `date desc` | `limit(200)` + `startAfter` | **COVERED** | `CICAgJim14AK` (`business_id ASC, date DESC`) |
| 9 | Attendance | `src/repositories/AttendanceRepository.ts:389-396` | `attendance_logs` | `business_id ==`, `employeeId ==`, `date >=`, `date <=` | `date desc` | — | **INDEX MISMATCH** | Index `(business_id, employeeId, date DESC)` déclaré sur `attendance_records` (`CICAgLiIkYMJ`), **absent** sur `attendance_logs` |
| 10 | Attendance | `src/repositories/AttendanceRepository.ts:413-432` | `attendance_logs` | `business_id ==`, `employeeId ==` (opt.), `date >=/<=` | `date desc` | `PaginatedRepository` | **INDEX MISMATCH** (si `employeeId` actif) / **COVERED** (sans `employeeId`) | Sans `employeeId` → `CICAgJim14AK` ; avec `employeeId` → **manquant** sur `attendance_logs` |
| 11 | Attendance | `src/hooks/useAttendance.ts:61-67` | `attendance_sessions` | `businessId ==`, `employeeId ==`, `status ==` | — | `limit(1)` | **NO COMPOSITE INDEX REQUIRED** | Égalités seules (`==`) |
| 12 | Attendance | `src/hooks/useAttendance.ts:98-102` | `attendance_logs` | `business_id ==` | *(aucun — tri mémoire)* | `limit(100)` | **NO COMPOSITE INDEX REQUIRED** | Risque métier de troncature (G5A-07) |
| 13 | GL | `src/hooks/useRealtimeEnterpriseSync.ts:52-56` | `ledger_transactions` | `business_id ==` | `date desc` | `limit(3000)` | **COVERED** | `CICAgJiUpoMK` (`business_id ASC, date DESC`) |
| 14 | GL | `src/domains/analytics/repositories/AnalyticsRepository.ts:104-123` | `ledger_transactions` | `business_id ==`, `type ==` (opt.), `branchId ==` (opt.) | `date desc` | `limit(150)` + `startAfter` | **COVERED** (0 ou 1 filtre) / **POTENTIALLY UNCOVERED** (`type` + `branchId` ensemble) | Mono-filtre couvert par `CICAgJjFqZMK` / `CICAgNi47oMK` ; combinaison `type+branchId` non indexée |
| 15 | GL | `src/repositories/LedgerRepository.ts:161-177` | `ledger_transactions` | `business_id ==`, `branchId in` (opt.), `departmentId in` (opt.) | — | `limit(options.limitTo)` | **POTENTIALLY UNCOVERED** (si `branchId` + `departmentId` ensemble) | Double `in` interdit/non indexé + `limit` non ordonné avant filtre date client |
| 16 | GL | `src/repositories/LedgerRepository.ts:218-238` | `ledger_transactions` | `business_id ==`, `branchId in` (opt.), `departmentId in` (opt.) | `date desc` | `pageSize` + `startAfter` | **COVERED** (1 filtre max) / **POTENTIALLY UNCOVERED** (2 filtres) | `CICAgNi47oMK` / `CICAgNiav4AK` pour 1 filtre ; 2 filtres combinés non couverts |
| 17 | Leaves | `src/repositories/LeaveRepository.ts:24-31, 42-46, 69-73` | `leave_requests`, `leaves` | `business_id ==`, `employeeId ==` (opt.) | — | — | **COVERED** | `CICAgJj7z4EJ` (`leave_requests`), `CICAgJjFqZML` (`leaves`) |
| 18 | Leaves | `src/services/query/DashboardQueryService.ts:86-90` | `leaves` | `business_id ==`, `status == "PENDING"` | — | `limit(300)` | **NO COMPOSITE INDEX REQUIRED** | Égalités seules (`==`) |
| 19 | FX Rates | `src/repositories/CurrencyRateRepository.ts:248-254, 349-355, 857-862` | `daily_exchange_rate_grids` | `businessId ==`, `effectiveDate <= / < / >=` | `effectiveDate desc` / `asc` | `limit(1)` ou plage | **POTENTIALLY UNCOVERED** | **0 index** déclaré pour `daily_exchange_rate_grids` |
| 20 | Analytics | `src/repositories/AnalyticsRepository.ts:35-48, 97-110` | `analytics_snapshots` | `business_id`/`businessId ==`, `periodKey >=/<=` | `generatedAt desc` | `limit(1)` ou plage | **POTENTIALLY UNCOVERED** | **0 index** déclaré pour `analytics_snapshots` |
| 21 | Cash | `src/domains/cash/services/TellerTransactionEngine.ts:543-549` | `teller_transactions` | `business_id ==`, `till_id ==`, `business_date >=/<=` | — | — | **POTENTIALLY UNCOVERED** | **0 index** déclaré pour `teller_transactions` |
| 22 | Transfers | `src/repositories/CustomerTransferRepository.ts:64-69` | `customer_transfers` | `business_id ==` | `created_at desc` | `limit(count)` | **POTENTIALLY UNCOVERED** | **0 index** déclaré pour `customer_transfers` |
| 23 | Admin | `src/modules/admin/AdminRepository.ts:93-98` | `enterprise_incidents` | `businessId ==`, `status in` | `createdAt desc` | — | **POTENTIALLY UNCOVERED** | **0 index** déclaré pour `enterprise_incidents` |
| 24 | Workflow | `src/modules/workflow/WorkflowRepository.ts:111-137` | `workflow_instances` | `businessId ==`, `entityId ==` (opt.), `status in` | — | — | **COVERED** | `CICAgNi47sMI` & `CICAgNiroIEJ` |
| 25 | Invitations | `src/modules/identity/IdentityContext.tsx:566-570`, `src/repositories/InvitationRepository.ts:222-226` | `invitations` | `normalizedEmail` / `email ==`, `status in` | — | `limit(5)` / `limit(50)` | **COVERED** | `CICAgLjRyYIK` & `CICAgLjRyYIJ` |
| 26 | Audit/Events | `src/hooks/useRealtimeEnterpriseSync.ts:89-107` | `events`, `audit_logs` | `business_id ==` | `timestamp desc` | `limit(100)` / `limit(200)` | **COVERED** | `CICAgJjF9oIK` & `CICAgJj7z4EK` |
| 27 | Notifications | `src/repositories/NotificationRepository.ts:250-254` | `notifications` | `business_id`/`businessId ==`, `read ==` (opt.) | `createdAt`/`created_at desc` | `limit(limitCount)` | **COVERED** | `CICAgJiH2JAJ`, `CICAgJiUpsMI`, `CICAgJjmiJEJ` |

---

## 7. Analyse détaillée des filtres de dates (Gate C)

- **Convention dominante :** Chaînes canoniques `YYYY-MM-DD` avec bornes **inclusives** `[startDate, endDate]` (`target >= start && target <= end`) dans `isDateInRange()` (`src/utils/dateNormalization.ts:340-351`), `matchesDateFilter()` (`L514-527`), `ExecutiveFilterContext.ts` (`L335-336, 356-357, 383-384`), `LedgerFilterEngine.ts` (`L150-159`), et les requêtes Firestore (`where("date", ">=", startDate)` + `where("date", "<=", endDate)`).
- **Années bissextiles & fin de mois :** Correctement gérées dans `isValidCalendarDate()` (`src/utils/dateNormalization.ts:11-22`), `formatPayrollCycleName()` (`src/utils/dateUtils.ts:86`, `Date.UTC(sYear, sMonth, 0)`), et `calculatePayrollPostingDate()` (`src/lib/payrollPostingDate.ts:61`).
- **Points de vigilance / défauts identifiés :**
  1. **Mélange UTC / Local / découpage naïf ISO dans `toDateOnly()` (G5A-04) :** Les Firestore `Timestamp` et timestamps numériques utilisent `getUTC*`, les objets `Date` utilisent `getFullYear/Month/Date` (fuseau local navigateur), et les chaînes ISO avec `T` (`2026-07-16T02:00:00.000Z` = 15 juillet 21h00 Haïti) sont découpées par `str.split('T')[0]` sans conversion de fuseau → risque de **décalage d'un jour** autour de minuit entre `getHaitiDateString()` (`America/Port-au-Prince`) et `toDateOnly()`.
  2. **Dates ambiguës `XX/YY/YYYY` (G5A-10) :** `toDateOnly()` (`L258`) interprète `MM/DD/YYYY` par défaut, alors que `normalizeCsvDate()` (`L380, L428`) interprète `DD/MM/YYYY` (`preferDayFirst = true`).
  3. **Tri chronologique sur `Timestamp` dans `calculateLedgerSummary()` (G5A-09) :** `new Date(a.date || 0).getTime()` (`src/services/cfo/LedgerFilterEngine.ts:218`) retourne `NaN` si `a.date` est un `Timestamp` Firestore non normalisé.
  4. **Persistence des filtres exécutifs (`ExecutiveFilterContext.tsx:97-156`) :** Mécanisme robuste avec TTL 12h, invalidation au changement de jour (`_persistedDate !== todayStr`), validation `startDate <= endDate`, et prise en charge explicite des dates vides ("All Dates").

---

## 8. Analyse Payroll

- **Verrouillage de paie (`PayrollLockService.ts:335-382`) :** Très bien conçu — interroge en parallèle `business_id` et `businessId` avec `status in [...LOCKED_PAYROLL_STATUSES]` et sentinelle `limit(101)` (fail-closed sur troncature, quota ou erreur réseau). Les deux index composites (`CICAgJiH2JAK` et `CICAgLiIkYMK`) sont `READY` en Production.
- **Q1 / Q2 et date comptable (`src/lib/payrollPostingDate.ts:51-63`) :** Les cycles Q1 (`1..15` → 15 du mois) et Q2 (`16..fin` → dernier jour dynamique du mois) sont cohérents, **sauf** pour un cycle `MONTHLY` démarrant le 1er du mois sans `effectiveAccountingDate` explicite, où `startStr` jour `<= 15` force `isFirstHalf = true` et produit le 15 du mois au lieu de la fin du mois (G5A-08).
- **Limitation client (`PayrollService.ts:199-217`) :** Les lectures `salary_advances`, `attendance_records`, `ledger_transactions` utilisent `limit(500)` sans `orderBy` ni borne de date Firestore — pour un locataire dépassant 500 documents, des pièces de la période courante peuvent être exclues.

---

## 9. Analyse Attendance

- **Synchronisation globale (`useRealtimeEnterpriseSync.ts:66-70`) et Analytics (`domains/analytics/repositories/AnalyticsRepository.ts:147-156`) :** Utilisent `attendance_logs` avec `business_id ==` + `orderBy("date", "desc")`, couvert par l'index `READY` `CICAgJim14AK`.
- **Défaut majeur d'indexation (`AttendanceRepository.ts:383-433`, G5A-01) :** `listByEmployeeAndDate()` et `listByBusinessPaginated(employeeId)` interrogent `attendance_logs` avec `(business_id ==, employeeId ==, date >=/<=, orderBy date desc)`. Or l'index `(business_id, employeeId, date DESC)` a été déployé sur `attendance_records` (`CICAgLiIkYMJ`), **pas sur `attendance_logs`** (qui ne possède que `(business_id, employeeId, clockIn DESC)`).
- **Troncature non ordonnée (`useAttendance.ts:98-114`, G5A-07) :** `limit(100)` sans `orderBy("date", "desc")` suivi d'un tri mémoire.

---

## 10. Analyse General Ledger

- **Flux principal (`useRealtimeEnterpriseSync.ts:52-56`) :** `ledger_transactions` trié par `date desc` avec `limit(3000)` — couvert par `CICAgJiUpoMK` (`READY`).
- **Requêtes multi-filtres (`LedgerRepository.ts:161-238`, G5A-03) :**
  - Combinaison `where("branchId", "in", branchIds)` + `where("departmentId", "in", deptIds)` non couverte / incompatible avec les limites Firestore sur clauses `in` multiples.
  - `listByBusiness()` applique `limit(options.limitTo)` sans `orderBy` avant le filtrage de dates côté client (`filterLedgerTransactions`).
  - Les requêtes filtrent uniquement sur `branchId` / `departmentId` (camelCase), ignorant les écritures portant uniquement `branch_id` / `department_id` (snake_case) alors que le filtre client gère les deux.
- **`AnalyticsRepository.fetchTransactions()` (`src/domains/analytics/repositories/AnalyticsRepository.ts:99-115`, G5A-06) :** Combinaison simultanée `type` + `branchId` + `orderBy("date", "desc")` non couverte par un index 4 champs ; `cacheKey` (L99) omet `options?.lastDoc?.id`, risquant de servir la page 1 pour les pages suivantes.

---

## 11. Analyse Leave Requests

- `LeaveRepository.ts` (`L24-91`) interroge `leave_requests` (SSOT) puis fallback `leaves` avec `business_id ==` et `employeeId ==` — couvert par `CICAgJj7z4EJ` et `CICAgJjFqZML` (`READY`), avec fallback résilient `employee_id` côté client.
- Le nouvel index `CICAgJim14AL` (`leave_requests | business_id ASC, status ASC, createdAt DESC`) est `READY` en Production et prêt pour les vues filtrées par statut triées par `createdAt`.
- `DashboardQueryService.ts:86-90` interroge encore la collection legacy `leaves` (`where("business_id", "==", businessId), where("status", "==", "PENDING")`) au lieu de `leave_requests` — risque de divergence d'indicateur dashboard si les nouvelles demandes sont uniquement dans `leave_requests`.

---

## 12. Analyse de l'isolation multi-tenant (Gate E)

- **Points forts :** Les requêtes principales (`PayrollLockService`, `LedgerRepository`, `AttendanceRepository`, `LeaveRepository`, `GovernanceExportService`, `useRealtimeEnterpriseSync`) imposent toutes `business_id` (et `PayrollLockService` / `AnalyticsSnapshotRepository` gèrent le double schéma `business_id` + `businessId`).
- **Points faibles identifiés :**
  1. **Hétérogénéité `business_id` vs `businessId` :** `attendance_sessions` (`useAttendance.ts:63`), `daily_exchange_rate_grids` (`CurrencyRateRepository.ts:250`), `enterprise_incidents` (`AdminRepository.ts:95`), `workflow_*` et `shift_templates` utilisent `businessId` (camelCase), tandis que `ledger_transactions`, `attendance_logs`, `leave_requests`, `employees` utilisent `business_id` (snake_case).
  2. **Hétérogénéité `branchId` vs `branch_id` :** `LedgerRepository` filtre en Firestore sur `branchId` uniquement, alors que des documents et index Production (`CICAgLjy8IAJ`) utilisent `branch_id`.
  3. **Filtre client `MANAGER` fail-open (`LedgerFilterEngine.ts:55-60`, G5A-09) :** Si `txBranch` est vide/absent, la transaction n'est pas filtrée pour un `MANAGER`. De même à la ligne 50, un document sans `txBizId` passe le filtre purement client.
  4. **Requêtes SuperAdmin sans filtre tenant (`SaaSLicensingConsole.tsx:318-321`, `useSystemHealth.ts:51`) :** Portée plateforme intentionnelle (`audit_logs`, `forensic_logs`), protégée par les Firestore Rules SuperAdmin.

---

## 13. Tests exécutés et résultats (Gate F)

Exécution isolée en lecture seule (`npx vitest run`, 0 accès Firestore Production, 0 modification de code) :

| Fichier de test | Tests | Résultat |
|---|---:|---|
| `src/tests/integration/DateNormalization.integration.test.ts` | 15 | **PASS** |
| `src/tests/unit/security/PayrollLockQuotaAndSecurityOptimization.test.ts` | 17 | **PASS** |
| `src/tests/unit/security/P0212PayrollSealingSecurity.test.ts` | 6 | **PASS** |
| `src/tests/unit/security/P0211PayrollReversalSecurity.test.ts` | 5 | **PASS** |
| `src/tests/unit/staff/LeaveRequestAndBadgeDownload.test.ts` | 6 | **PASS** |
| `src/tests/unit/usePaginatedData.test.ts` | 2 | **PASS** |
| `src/tests/unit/security/Phase20SecurityRbacTenantIsolation.test.ts` | 17 | **PASS** |
| `src/tests/unit/Phase21CanonicalTenantSchema.test.ts` | 3 | **PASS** |
| **Total** | **71** | **71/71 PASS** |

**Couverture manquante constatée dans les tests :** Aucun test dédié ne vérifie les limites de fuseau horaire Haïti (`America/Port-au-Prince`) vs UTC sur `toDateOnly()`, les cycles `MONTHLY` dans `calculatePayrollPostingDate()`, les requêtes `AttendanceRepository.listByEmployeeAndDate()` sur Emulator, ni le filtrage combiné `branchId + departmentId` dans `LedgerRepository`.

---

## 14. Anomalies avec sévérité & 15. Fichiers et lignes justificatifs

### G5A-01 — `HIGH` — Index composite manquant sur `attendance_logs` (`employeeId + date DESC`)
- **Fichier & lignes :** `src/repositories/AttendanceRepository.ts:383-433`
- **Comportement observé :** `listByEmployeeAndDate()` (L389-396) et `listByBusinessPaginated()` avec `employeeId` (L413-432) interrogent `attendance_logs` avec `where("business_id", "==")`, `where("employeeId", "==")`, `where("date", ">=/<=")`, `orderBy("date", "desc")`.
- **Risque :** Erreur Firestore `FAILED_PRECONDITION` (index manquant) en Production dès qu'un parcours appelle ces méthodes avec un `employeeId`.
- **Preuve :** Dans `firestore.indexes.json`, `(business_id ASC, employeeId ASC, date DESC)` existe sur `attendance_records` (`CICAgLiIkYMJ`), pas sur `attendance_logs` (qui n'a que `clockIn DESC`).
- **Recommandation :** Ajouter l'index `(business_id ASC, employeeId ASC, date DESC)` sur `attendance_logs` dans `firestore.indexes.json` lors d'un prochain Gate de remédiation.
- **Confirmation :** Aucune modification effectuée.

### G5A-02 — `HIGH` — Aucun index composite pour `daily_exchange_rate_grids`
- **Fichier & lignes :** `src/repositories/CurrencyRateRepository.ts:248-254, 349-355, 857-862`
- **Comportement observé :** Trois requêtes filtrent `daily_exchange_rate_grids` par `where("businessId", "==")` + inégalité sur `effectiveDate` (`<=`, `<`, `>=`/`<=`) + `orderBy("effectiveDate", "desc"/"asc")`.
- **Risque :** Échec silencieux ou repli vers `DEFAULT_RATE_GRID_VALUES` en Production si la grille du jour n'existe pas encore (héritage quotidien ou historique de taux).
- **Preuve :** `0` index pour `daily_exchange_rate_grids` dans `firestore.indexes.json` et dans l'inventaire Production (43 index).
- **Recommandation :** Déclarer `(businessId ASC, effectiveDate DESC)` et `(businessId ASC, effectiveDate ASC)` sur `daily_exchange_rate_grids`.
- **Confirmation :** Aucune modification effectuée.

### G5A-03 — `HIGH` — Double filtre `in` et troncature `limit` avant filtre date dans `LedgerRepository`
- **Fichier & lignes :** `src/repositories/LedgerRepository.ts:161-239`
- **Comportement observé :** (1) `listByBusiness` et `listByBusinessPaginated` poussent simultanément `where("branchId", "in", branchIds)` et `where("departmentId", "in", deptIds)` sans index 4 champs ; (2) `listByBusiness` applique `limit(options.limitTo)` sans `orderBy` ni borne de date Firestore avant `filterLedgerTransactions()` ; (3) le filtre Firestore ignore `branch_id`/`department_id` (snake_case).
- **Risque :** Erreur Firestore lors de filtres combinés branche + département, ou omission silencieuse de transactions du Grand Livre dans la période demandée.
- **Preuve :** Inspection directe de `src/repositories/LedgerRepository.ts:161-239`.
- **Recommandation :** Appliquer les bornes de date ou `orderBy("date", "desc")` côté Firestore avant `limit`, éviter deux clauses `in` simultanées, et harmoniser `branchId`/`branch_id`.
- **Confirmation :** Aucune modification effectuée.

### G5A-04 — `HIGH` — Incohérence fuseau horaire UTC / local / découpage ISO dans `toDateOnly()`
- **Fichier & lignes :** `src/utils/dateNormalization.ts:150-218`
- **Comportement observé :** `Timestamp` → `getUTC*` (UTC) ; `Date` → `getFullYear/Month/Date` (local navigateur) ; ISO avec `T` → `str.split('T')[0]` (ignore l'offset/UTC).
- **Risque :** Décalage d'un jour sur les transactions, pointages ou filtres créés en soirée en Haïti (`America/Port-au-Prince`, UTC-5/UTC-4) entre `getHaitiDateString()` et `toDateOnly()`.
- **Preuve :** Inspection directe de `src/utils/dateNormalization.ts:151-218` vs `src/utils/dateUtils.ts:26-47`.
- **Recommandation :** Définir une politique unique (conversion explicite en `America/Port-au-Prince` pour les instants UTC/Timestamp, et préservation stricte des chaînes `YYYY-MM-DD`).
- **Confirmation :** Aucune modification effectuée.

### G5A-05 — `MEDIUM` — Index composites absents pour `analytics_snapshots`
- **Fichier & lignes :** `src/repositories/AnalyticsRepository.ts:35-48, 97-110`
- **Comportement observé :** Requêtes `where("business_id"/"businessId", "==")` + `orderBy("generatedAt", "desc")` et `where("periodKey", ">=/<=")`.
- **Risque :** Échec Firestore `FAILED_PRECONDITION` lors de la lecture des snapshots analytiques.
- **Preuve :** `0` index pour `analytics_snapshots` dans `firestore.indexes.json`.
- **Recommandation :** Ajouter les index composites requis ou vérifier si `AnalyticsSnapshotRepository` est appelé en Production.
- **Confirmation :** Aucune modification effectuée.

### G5A-06 — `MEDIUM` — Autres index composites manquants & clé de cache paginée incomplète
- **Fichier & lignes :** `src/domains/cash/services/TellerTransactionEngine.ts:543-549` (`teller_transactions`), `src/repositories/CustomerTransferRepository.ts:64-69` (`customer_transfers`), `src/modules/admin/AdminRepository.ts:93-98` (`enterprise_incidents`), `src/domains/analytics/repositories/AnalyticsRepository.ts:99-115` (`ledger_transactions` `type+branchId+date` + `cacheKey` sans `lastDoc?.id`).
- **Comportement observé :** Index composites absents de `firestore.indexes.json` pour ces 4 requêtes ; `fetchTransactions` réutilise la même `cacheKey` pour toutes les pages.
- **Risque :** Échecs de requête sur filtres combinés / historiques de caisse / transferts clients / incidents admin, et pagination bloquée sur la page 1 pendant 15s.
- **Preuve :** Comparaison directe avec les 43 index de `firestore.indexes.json` et inspection de `AnalyticsRepository.ts:99`.
- **Recommandation :** Ajouter les index manquants nécessaires et inclure `options?.lastDoc?.id` dans `cacheKey`.
- **Confirmation :** Aucune modification effectuée.

### G5A-07 — `MEDIUM` — `useAttendance` tronque à 100 documents non triés + mélange `businessId`/`business_id`
- **Fichier & lignes :** `src/hooks/useAttendance.ts:61-67, 98-114`
- **Comportement observé :** `attendance_logs` est lu avec `limit(100)` sans `orderBy("date", "desc")` (tri mémoire ensuite) ; `attendance_sessions` filtre sur `businessId` (camelCase).
- **Risque :** Disparition des pointages les plus récents dès qu'un locataire dépasse 100 documents dans `attendance_logs`.
- **Preuve :** `useAttendance.ts:98-113` alors que `CICAgJim14AK` (`business_id ASC, date DESC`) est désormais `READY` en Production.
- **Recommandation :** Ajouter `orderBy("date", "desc")` dans `qLogs`.
- **Confirmation :** Aucune modification effectuée.

### G5A-08 — `MEDIUM` — `calculatePayrollPostingDate()` classe un cycle `MONTHLY` démarrant le 1er en Q1
- **Fichier & lignes :** `src/lib/payrollPostingDate.ts:51-58`
- **Comportement observé :** Sans `label` ni `effectiveAccountingDate`, la condition `startStr ? parseInt(startStr.split("-")[2], 10) <= 15 : true` classe tout cycle `MONTHLY` du 1er au 30/31 en `isFirstHalf = true` → date comptable au 15 du mois.
- **Risque :** Erreur de date de comptabilisation pour les cycles mensuels.
- **Preuve :** Inspection directe de `src/lib/payrollPostingDate.ts:51-58`.
- **Recommandation :** Vérifier explicitement `cycleType === "MONTHLY"` ou `endDate > 15` avant de déduire `isFirstHalf`.
- **Confirmation :** Aucune modification effectuée.

### G5A-09 — `MEDIUM` — `LedgerFilterEngine` : filtre `MANAGER` fail-open & tri `Timestamp` `NaN`
- **Fichier & lignes :** `src/services/cfo/LedgerFilterEngine.ts:49-60, 217-219`
- **Comportement observé :** (1) Si `txBranch` est vide, un `MANAGER` voit la transaction ; (2) `new Date(a.date || 0).getTime()` produit `NaN` si `a.date` est un `Timestamp` Firestore.
- **Risque :** Fuite de visibilité inter-succursale côté UI pour les écritures sans `branchId` et solde cumulé corrompu si des `Timestamp` bruts atteignent `calculateLedgerSummary()`.
- **Preuve :** Inspection directe de `src/services/cfo/LedgerFilterEngine.ts:55-60, 217-219`.
- **Recommandation :** Passer le filtre `MANAGER` en fail-closed (`!txBranch || txBranch !== currentBranchId`) et normaliser les dates via `toDateOnly()` dans le tri.
- **Confirmation :** Aucune modification effectuée.

### G5A-10 — `LOW` — Défaut d'interprétation différent entre `toDateOnly` et `normalizeCsvDate` + `DashboardQueryService` sur `leaves`
- **Fichier & lignes :** `src/utils/dateNormalization.ts:258` vs `L428` ; `src/services/query/DashboardQueryService.ts:86-90`
- **Comportement observé :** `toDateOnly` interprète les dates ambiguës `XX/YY/YYYY` en `MM/DD/YYYY`, tandis que `normalizeCsvDate` interprète `DD/MM/YYYY` ; `DashboardQueryService` compte les congés en attente sur la collection legacy `leaves` au lieu de `leave_requests`.
- **Risque :** Inversion jour/mois lors de saisie/import ambigu et compteur dashboard potentiellement à 0 malgré des demandes dans `leave_requests`.
- **Preuve :** Inspection directe des fichiers cités.
- **Recommandation :** Aligner la convention de date par défaut (Haïti = `DD/MM/YYYY` ou ISO strict) et migrer `DashboardQueryService` vers `leave_requests` (avec fallback `leaves`).
- **Confirmation :** Aucune modification effectuée.

---

## 16. Risques non vérifiés

- **Exécution réelle sur Firestore Production avec données métier :** Non exécutée (interdit en Gate 5A READ-ONLY).
- **Fréquence d'appel runtime de `AnalyticsSnapshotRepository` et `AdminRepository.getActiveIncidents` :** Vérifiée statiquement, non profilée sur trafic Production.
- **Requêtes dynamiques construites dans des hooks génériques (`useRealtimeSubscription.ts`, `PaginatedRepository.ts`) :** Dépendent des paramètres passés par chaque écran appelant.

---

## 17. Recommandations classées par priorité

1. **Priorité 1 (HIGH) — Gate 5B (Remédiation index & requêtes critiques) :**
   - Ajouter les index composites manquants (`attendance_logs` `business_id+employeeId+date DESC`, `daily_exchange_rate_grids` `businessId+effectiveDate DESC/ASC`, `teller_transactions`, `customer_transfers`, `analytics_snapshots`, `enterprise_incidents`).
   - Corriger `LedgerRepository.ts` (suppression de la troncature non ordonnée avant filtrage date, sécurisation des filtres combinés `branchId` + `departmentId`).
   - Harmoniser `toDateOnly()` (`dateNormalization.ts`) sur le fuseau canonique `America/Port-au-Prince` pour les `Timestamp`/ISO UTC.
2. **Priorité 2 (MEDIUM) — Gate 5B :**
   - Ajouter `orderBy("date", "desc")` dans `useAttendance.ts:98-102`.
   - Corriger `calculatePayrollPostingDate()` pour les cycles `MONTHLY`.
   - Durcir `LedgerFilterEngine.ts` (fail-closed `MANAGER` + tri via `toDateOnly`) et inclure `lastDoc?.id` dans `AnalyticsRepository.fetchTransactions` `cacheKey`.
3. **Priorité 3 (LOW) — Gate 5C (Tests de non-régression) :**
   - Ajouter des tests unitaires/Emulator couvrant fuseau Haïti vs UTC, cycles `MONTHLY`/Q1/Q2, `AttendanceRepository.listByEmployeeAndDate()`, et `LedgerRepository` combiné.

---

## 18. Prochaine Gate recommandée

**`GATE 5B — TARGETED REMEDIATION OF FIRESTORE QUERIES, DATE NORMALIZATION & MISSING COMPOSITE INDEXES`** (soumise à autorisation explicite avant toute modification).
