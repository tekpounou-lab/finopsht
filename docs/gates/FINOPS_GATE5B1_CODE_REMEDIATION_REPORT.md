# FINOPS ERP — GATE 5B-1 : CONTROLLED CODE REMEDIATION REPORT

**Verdict final :** `GATE 5B-1 PASS — CODE REMEDIATION AND LOCAL VALIDATION SUCCESSFUL`

---

## 1. SHA initial & identité

| Paramètre | Valeur vérifiée |
|---|---|
| Date / heure | `2026-12-14T23:06:00-05:00` |
| Dépôt | `C:\Users\yjanvier\Documents\finopsht\finopsht` (`main`, `https://github.com/tekpounou-lab/finopsht.git`) |
| SHA initial (`HEAD == origin/main`) | `d7408d11a87592a98c3a417bf7167fc1c1e084d7` |
| SHA local final | `d7408d11a87592a98c3a417bf7167fc1c1e084d7` |
| Fichiers stagés (`git diff --cached`) | `0` |
| `firestore.indexes.json` / `firestore.rules` | **Non modifiés** |

---

## 2. Liste des fichiers modifiés et créés

### Fichiers applicatifs modifiés (9 fichiers — `475 insertions(+), 124 deletions(-)`)
1. `src/services/cfo/LedgerFilterEngine.ts`
2. `src/utils/dateNormalization.ts`
3. `src/lib/payrollPostingDate.ts`
4. `src/repositories/AttendanceRepository.ts`
5. `src/repositories/CurrencyRateRepository.ts`
6. `src/repositories/LedgerRepository.ts`
7. `src/domains/analytics/repositories/AnalyticsRepository.ts`
8. `src/hooks/useAttendance.ts`
9. `src/services/query/DashboardQueryService.ts`

### Fichier de test créé (1 fichier)
- `src/tests/unit/Gate5B1QueryAndDateRemediation.test.ts` (`21` tests unitaires ciblés)

### Rapports créés (2 fichiers)
- `FINOPS_GATE5B1_PROPOSED_FIRESTORE_INDEX_CHANGES.md`
- `FINOPS_GATE5B1_CODE_REMEDIATION_REPORT.md`

---

## 3. Classification des anomalies Gate 5A (G5A-01 à G5A-10)

| ID | Sévérité Gate 5A | Statut Gate 5B-1 | Synthèse |
|---|---|---|---|
| **G5A-01** | `HIGH` | **PARTIALLY FIXED** *(code sécurisé ; index `attendance_logs` préparé pour Gate 5B-2)* | `AttendanceRepository.listByEmployeeAndDate` et `listByBusinessPaginated` basculent proprement sur l'index Production `READY` (`CICAgJim14AK`, `business_id + date DESC`) en cas d'erreur `failed-precondition` ; l'index 3 champs `attendance_logs` est proposé dans `FINOPS_GATE5B1_PROPOSED_FIRESTORE_INDEX_CHANGES.md` (`P-01`). |
| **G5A-02** | `HIGH` | **PARTIALLY FIXED** *(code sécurisé ; index `daily_exchange_rate_grids` préparés pour Gate 5B-2)* | `CurrencyRateRepository` (`getTodayRates`, `syncYesterdayRatesToToday`, `getRatesForPeriod`) ajoute un fallback borné par tenant uniquement sur `failed-precondition`, tout en propageant explicitement les erreurs `permission-denied`/auth/réseau (zéro masquage silencieux). Index `P-02`/`P-03` proposés pour Gate 5B-2. |
| **G5A-03** | `HIGH` | **FIXED** | `LedgerRepository.listByBusiness` pousse `where("date", ">=/<=")` et `orderBy("date", "desc")` (couvert par `CICAgJiUpoMK` `READY`) avant toute limite, élimine les doubles clauses `in`, déduplique par ID et préserve la compatibilité `branch_id`/`department_id`. `listByBusinessPaginated` borne à 1 seule clause `in` (≤ 30) et filtre le 2e axe de manière déterministe. |
| **G5A-04** | `HIGH` | **FIXED** | `toDateOnly()` unifie tous les instants réels (`Timestamp`, `{ seconds }`, `Date`, epoch, ISO avec `Z` ou `±HH:MM`) via `formatInstantToCalendarDate()` (politique `HAITI` `America/Port-au-Prince` par défaut + option `UTC` et helpers `toHaitiBusinessDate` / `toUtcDateOnly`), tout en préservant verbatim les chaînes métier `YYYY-MM-DD` et en rejetant les dates invalides. |
| **G5A-05** | `MEDIUM` | **NOT FIXED** *(hors périmètre code 5B-1 ; index préparés en Gate H)* | Index `analytics_snapshots` (`P-04`, `P-05`, `P-06`) documentés dans `FINOPS_GATE5B1_PROPOSED_FIRESTORE_INDEX_CHANGES.md` pour Gate 5B-2. |
| **G5A-06** | `MEDIUM` | **FIXED** *(AnalyticsRepository)* / **PARTIALLY FIXED** *(index secondaires en Gate H)* | `AnalyticsRepository.fetchTransactions` inclut désormais `lastDoc?.id`, `startDate`, `endDate` dans `cacheKey` et évite la requête 4 champs non couverte (`type + branchId + date`). Les index secondaires (`teller_transactions`, `customer_transfers`, `enterprise_incidents` — `P-07` à `P-09`) sont préparés en Gate H. |
| **G5A-07** | `MEDIUM` | **FIXED** | `useAttendance.ts` ajoute `orderBy("date", "desc")` avant `limit(100)` (couvert par `CICAgJim14AK` `READY`) avec déduplication par ID. |
| **G5A-08** | `MEDIUM` | **FIXED** | `calculatePayrollPostingDate()` distingue explicitement `MONTHLY`, `Q1`, `Q2`, et infère un cycle mensuel complet (`1..30/31`) en fin de mois (UTC-safe, années bissextiles gérées). |
| **G5A-09** | `MEDIUM` *(sécurité prioritaire)* | **FIXED** | `LedgerFilterEngine.ts` passe en **fail-closed** pour `MANAGER` (refus si `branchId`/`branch_id` ou `currentBranchId` absent) et pour `business_id`/`businessId` absent ; le tri chronologique dans `calculateLedgerSummary()` gère `Timestamp`, `Date`, ISO et dates invalides sans `NaN`. |
| **G5A-10** | `LOW` | **FIXED** | `toDateOnly()` expose `ambiguousOrder: "MDY" | "DMY" | "REJECT"` ; `normalizeCsvDate()` n'invente plus la date du jour sur date invalide ; `DashboardQueryService.queryMetrics()` interroge `leave_requests` (canonique) + `leaves` (historique) avec déduplication par ID. |

---

## 4 & 5. Détail et justification des changements par fichier

1. **`src/services/cfo/LedgerFilterEngine.ts` (Gate B — Sécurité prioritaire) :**
   - Isolation tenant fail-closed (`!txBizId || txBizId !== businessId`).
   - Isolation `MANAGER` fail-closed (`!currentBranchId` ou `!txBranch || txBranch !== currentBranchId` → rejeté).
   - Remplacement de `new Date(a.date || 0).getTime()` par `resolveSortableMs()` (support natif `Timestamp.toDate()`, `{ seconds, nanoseconds }`, `Date`, `toDateOnly()`, zéro `NaN`).
2. **`src/utils/dateNormalization.ts` (Gate C & G5A-10) :**
   - Ajout de `formatInstantToCalendarDate(d, timezone)` (`America/Port-au-Prince` ou `UTC`), `toHaitiBusinessDate()`, `toUtcDateOnly()`, et `ToDateOnlyOptions` (`timezone`, `ambiguousOrder`).
   - Préservation stricte des chaînes `YYYY-MM-DD` et datetimes naïfs sans décalage de fuseau ; projection cohérente des instants ISO avec `Z` / `±HH:MM`, `Timestamp`, `Date` et nombres epoch.
   - Rejet strict des dates invalides (`2026-02-29`, `2026-02-30`, `99/99/2026`) y compris dans `normalizeCsvDate()`.
3. **`src/lib/payrollPostingDate.ts` (Gate G — G5A-08) :**
   - Traitement explicite `MONTHLY`, `Q2`/`REGULAR_SECOND_HALF`, `Q1`/`REGULAR_FIRST_HALF` et inférence basée sur `startDay` + `endDay` avec `Date.UTC(year, month, 0)`.
4. **`src/repositories/AttendanceRepository.ts` (Gate D — G5A-01) :**
   - Conservation de la requête `attendance_logs` `(business_id, employeeId, date DESC)` + fallback automatique uniquement sur `failed-precondition` vers l'index Production `READY` (`CICAgJim14AK`) avec filtrage `employeeId || employee_id`.
5. **`src/repositories/CurrencyRateRepository.ts` (Gate E — G5A-02) :**
   - Ajout de `isFirestoreMissingIndexError()` ; fallback borné par tenant (`limit(120)` / `limit(366)`) uniquement sur index manquant dans `getTodayRates`, `syncYesterdayRatesToToday`, `getRatesForPeriod` ; propagation stricte des erreurs permission/auth/réseau.
6. **`src/repositories/LedgerRepository.ts` (Gate F — G5A-03) :**
   - `listByBusiness` : bornes de date Firestore + `orderBy("date", "desc")` avant `limit`, suppression des doubles clauses `in`, déduplication par ID.
   - `listByBusinessPaginated` : bornes de date Firestore + au plus 1 clause `in` (≤ 30) et filtrage déterministe du second axe.
7. **`src/domains/analytics/repositories/AnalyticsRepository.ts` (Gate G — G5A-06) :**
   - Clé de cache complète incluant `lastDoc?.id`, `startDate`, `endDate`, `limitSize` ; suppression de la combinaison non indexée `type + branchId` dans Firestore.
8. **`src/hooks/useAttendance.ts` (Gate G — G5A-07) :**
   - Ajout de `orderBy("date", "desc")` avant `limit(100)` et déduplication par ID dans `onSnapshot`.
9. **`src/services/query/DashboardQueryService.ts` (Gate G — G5A-10) :**
   - Interrogation parallèle de `leave_requests` + `leaves` (`status == "PENDING"`) et déduplication par `doc.id`.

---

## 6, 7, 8 & 9. Validation locale (Gate I)

| Contrôle | Avant Gate 5B-1 | Après Gate 5B-1 | Résultat |
|---|---|---|---|
| Suites de référence Gate 5A (8 fichiers) | `71/71 PASS` | `71/71 PASS` | **PASS (0 régression)** |
| Nouvelle suite `Gate5B1QueryAndDateRemediation.test.ts` | — | `21/21 PASS` | **PASS** |
| **Total Vitest** | `71/71` | **`92/92 PASS` (9/9 fichiers)** | **PASS** |
| `npm run lint` (`tsc --noEmit`) | — | Exit code `0` | **PASS** |
| `npx tsc --noEmit` | — | Exit code `0` | **PASS** |
| `npm run build` (Vite + `dist/server.cjs` + `api/_server.cjs`) | — | Exit code `0` (`built in 24.86s`, CJS `1.4mb`) | **PASS** |

---

## 10, 11 & 12. Régressions, anomalies non corrigées et risques résiduels

- **Régressions constatées :** `Aucune` (`0`).
- **Anomalies non corrigées (intentionnellement différées) :**
  - Les nouveaux index composites (`P-01` à `P-09`) ne sont pas encore ajoutés à `firestore.indexes.json` ni déployés en Production (interdit en Gate 5B-1).
  - En attendant le déploiement de `P-01` (`attendance_logs`), `P-02`/`P-03` (`daily_exchange_rate_grids`), les fallbacks bornés côté client protègent le runtime sans perte de données sur les volumes courants, mais nécessitent le déploiement des index en Gate 5B-2 pour les gros volumes.

---

## 13, 14, 15 & 16. Conformité, État Git final & Prochaine Gate

- **Aucune écriture Production :** Confirmé — 0 appel d'écriture Firestore Production, 0 déploiement Firebase/Vercel, 0 modification des Rules ou des index Production.
- **État Git final :** `HEAD = d7408d11a87592a98c3a417bf7167fc1c1e084d7`, `STAGED = 0`, `9` fichiers modifiés dans le working tree local uniquement (aucun `git add`, `commit` ou `push`).
- **Prochaine Gate recommandée :** **`GATE 5B-2 — CONTROLLED INDEX ADDITIONS (firestore.indexes.json), REVIEW, COMMIT & DEPLOYMENT`** (soumise à autorisation explicite).
