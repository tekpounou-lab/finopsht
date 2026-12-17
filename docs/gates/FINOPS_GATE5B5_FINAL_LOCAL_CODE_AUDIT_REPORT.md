# FINOPS ERP — GATE 5B-5 : FINAL LOCAL CODE AUDIT BEFORE ISOLATED APPLICATION COMMIT

**Verdict final :** `GATE 5B-5 FAILED — APPLICATION REGRESSION OR VALIDATION FAILURE`

L'exécution de la suite complète `npm run test` (section 4.2) a mis en évidence **2 régressions réelles** introduites dans `src/utils/dateNormalization.ts` pendant le Gate 5B-1, provoquant **5 échecs de tests de non-régression** sur 3 suites existantes (`dateNormalization.test.ts`, `BIFilterSynchronizationE2E.test.tsx`, `ForensicDateFilteringIntegrity.test.ts`).

**Conformément aux interdictions absolues de Gate 5B-5 (§4 et §7), aucune modification de code, aucun staging, aucun commit, aucun push et aucun déploiement n'ont été effectués.**

---

## 1. Identité et synchronisation

| Paramètre | Valeur vérifiée |
|---|---|
| Horodatage | `2026-12-14T23:40:35-05:00` |
| Dépôt | `C:\Users\yjanvier\Documents\finopsht\finopsht` |
| Branche | `main` |
| Remote `origin` | `https://github.com/tekpounou-lab/finopsht.git` |
| Projet Firebase | `finopsht` (`231531725507`) |
| `HEAD` / `origin/main` | `48b224bfad8e42ec7f0f47ffd7d542acadc98b36` (`HEAD == origin/main`) |
| Fichiers stagés (`git diff --cached`) | `0` |

---

## 2. Périmètre des fichiers (10 fichiers attendus vérifiés)

- **9 fichiers applicatifs modifiés (`475 insertions(+), 124 deletions(-)`) :**
  1. `src/domains/analytics/repositories/AnalyticsRepository.ts` (`31 +/-`)
  2. `src/hooks/useAttendance.ts` (`5 +/-`)
  3. `src/lib/payrollPostingDate.ts` (`35 +/-`)
  4. `src/repositories/AttendanceRepository.ts` (`111 +/-`)
  5. `src/repositories/CurrencyRateRepository.ts` (`80 +/-`)
  6. `src/repositories/LedgerRepository.ts` (`88 +/-`)
  7. `src/services/cfo/LedgerFilterEngine.ts` (`55 +/-`)
  8. `src/services/query/DashboardQueryService.ts` (`26 +/-`)
  9. `src/utils/dateNormalization.ts` (`168 +/-`)
- **1 fichier de test applicatif non suivi :**
  10. `src/tests/unit/Gate5B1QueryAndDateRemediation.test.ts`
- **Intégrité hors périmètre :** `firestore.indexes.json` propre (`INDEXES_CLEAN = True`, `52` uniques, `0` doublon, `fieldOverrides = []`), `firestore.rules` propre (`RULES_CLEAN = True`), aucun autre fichier applicatif/config/dépendance modifié, `STAGED = 0`.
- **Rapports Markdown :** identifiés séparément (non inclus dans le périmètre applicatif).

---

## 3. Audit technique du diff (A–H)

| Volet | Fichier(s) | Statut | Observation |
|---|---|---|---|
| **A. LedgerFilterEngine** | `src/services/cfo/LedgerFilterEngine.ts` | **PASS** | Isolation tenant + `MANAGER` fail-closed vérifiées ; tri chronologique `Timestamp`/`Date`/ISO/invalide sans `NaN` vérifié. |
| **B. Normalisation des dates** | `src/utils/dateNormalization.ts` | **FAIL (2 régressions)** | Voir section 4 ci-dessous (REG-5B5-01 et REG-5B5-02). |
| **C. Payroll posting date** | `src/lib/payrollPostingDate.ts` | **PASS** | `MONTHLY`, `Q1`, `Q2`, années bissextiles et `effectiveAccountingDate` vérifiés. |
| **D. Attendance** | `AttendanceRepository.ts`, `useAttendance.ts` | **PASS** | Tenant scope, `orderBy("date", "desc")` avant `limit(100)`, fallback uniquement sur `failed-precondition` vers `CICAgJim14AK`. |
| **E. CurrencyRateRepository** | `src/repositories/CurrencyRateRepository.ts` | **PASS** | Cohérent avec P-02/P-03 (`READY`), fallback borné uniquement sur `failed-precondition`, propagation stricte de `permission-denied`/réseau. |
| **F. LedgerRepository** | `src/repositories/LedgerRepository.ts` | **PASS** | Bornes de date + `orderBy("date", "desc")` avant `limit`, suppression du double `in`, déduplication, compatibilité `branch_id`/`department_id`. |
| **G. AnalyticsRepository** | `src/domains/analytics/repositories/AnalyticsRepository.ts` | **PASS** | `cacheKey` incluant `lastDoc?.id`, `startDate`, `endDate` ; évitement de la combinaison 4 champs non indexée. |
| **H. DashboardQueryService** | `src/services/query/DashboardQueryService.ts` | **PASS** | Lecture canonique `leave_requests` + fallback `leaves` avec déduplication par ID. |

---

## 4. Résultats des 5 validations (Section 4)

| # | Commande exécutée | Exit code | Résultat détaillé |
|---|---|---:|---|
| 4.1 | `npx vitest run src/tests/unit/Gate5B1QueryAndDateRemediation.test.ts` | `0` | **PASS** — `1/1` fichier, `21/21` tests PASS (`3.39s`) |
| 4.2 | `npm run test` (`vitest run`) | `1` | **FAIL** — `186 passed \| 37 failed (223 files)` ; `1938 passed \| 89 failed \| 130 skipped (2157 tests)` (`48.68s`) |
| 4.3 | `npm run lint` (`tsc --noEmit`) | `0` | **PASS** |
| 4.4 | `npx tsc --noEmit` | `0` | **PASS** |
| 4.5 | `npm run build` | `0` | **PASS** (Vite `22.09s` + `dist/server.cjs` `1.4mb` + `api/_server.cjs` `1.4mb`) |

### Régressions directement causées par Gate 5B-1 (BLOQUANTES)

#### `REG-5B5-01` — Changement du comportement par défaut de `toDateOnly()` sur les instants UTC/ISO
- **Fichier responsable :** `src/utils/dateNormalization.ts` (`toDateOnly()` projette désormais par défaut en `America/Port-au-Prince` au lieu de `UTC`/date calendaire ISO).
- **Tests existants cassés (4 tests sur 3 fichiers) :**
  1. `src/tests/unit/BIFilterSynchronizationE2E.test.tsx:18` — `toDateOnly("2026-10-01T00:00:00.000Z")` : attendu `"2026-10-01"`, reçu `"2026-09-30"`.
  2. `src/tests/unit/BIFilterSynchronizationE2E.test.tsx:35` — `toDateOnly("2026-07-15T02:30:00+02:00")` : attendu `"2026-07-15"`, reçu `"2026-07-14"`.
  3. `src/tests/unit/dateNormalization.test.ts:143` — `areDatesEqual("15/07/2026", "2026-07-15T00:00:00Z")` : attendu `true`, reçu `false`.
  4. `src/tests/unit/ForensicDateFilteringIntegrity.test.ts:40` — `matchesDateFilter("2026-04-01T00:00:00.000Z", "2026-03-01", "2026-03-31")` : attendu `false`, reçu `true` (l'instant du 1er avril 00:00Z a glissé au 31 mars).
- **Cause racine :** Les suites existantes et le contrat historique de `toDateOnly()` attendent que le défaut de `toDateOnly()` soit neutre/UTC (ou préserve la date calendaire d'un ISO avec offset explicite), tandis que la projection en heure haïtienne doit passer par `toHaitiBusinessDate()` ou `{ timezone: "HAITI" }`.

#### `REG-5B5-02` — Retour prématuré dans l'étape 3d empêchant le parsing des dates textuelles avec tirets (`15-Jul-2026`)
- **Fichier responsable :** `src/utils/dateNormalization.ts` (étape 3d : `if (parts.length === 3) { ... return resolveFallback(fallbackDate); }`).
- **Test existant cassé (1 test) :**
  - `src/tests/unit/dateNormalization.test.ts:97` — `toDateOnly('15-Jul-2026')` : attendu `"2026-07-15"`, reçu `""`.
- **Cause racine :** `"15-Jul-2026"` se découpe en 3 parties `["15", "Jul", "2026"]` ; comme `p2` est `NaN`, le nouveau `return resolveFallback(fallbackDate)` ajouté en fin de bloc 3d court-circuite l'étape 3e (`parseTextDateToIsoDate()`).

### Échecs préexistants dans `npm run test` (hors périmètre Gate 5B-1)
Les autres fichiers en échec dans `npm run test` relèvent de tests préexistants dépendant de l'émulateur Firestore, d'un serveur HTTP local (`/api/transfers/*`), d'un utilisateur authentifié (`CentralExchangeRatesModule.test.ts:352`), ou de snapshots de règles antérieurs (`tests/unit/FirestoreRulesModGov8.test.ts`), et ne sont pas causés par les 9 fichiers modifiés.

---

## 5 & 6. Non-régression des index & contrôle final

- `firestore.indexes.json` : `0` modification locale, `52` définitions uniques (`0` doublon, `fieldOverrides = []`), aligné avec les `52/52 READY` de Gate 5B-4.
- `firestore.rules` : `0` modification locale.
- Les `10` fichiers du périmètre Gate 5B-1 restent non stagés (`STAGED = 0`) et non commités (`HEAD = 48b224bfad8e42ec7f0f47ffd7d542acadc98b36`).

---

## 7. Confirmation des interdictions & recommandation

- **Interdictions respectées :** Aucun `git add`, `commit`, `push`, `reset`, `checkout`, aucune modification de fichier applicatif, aucun déploiement Firebase/Vercel et aucune écriture Firestore n'ont été exécutés.
- **Correction minimale recommandée (pour une Gate dédiée `GATE 5B-5R` après autorisation explicite) :**
  1. Dans `src/utils/dateNormalization.ts`, conserver `timezone: "UTC"` par défaut dans `toDateOnly()` (et garder `toHaitiBusinessDate()` / `{ timezone: "HAITI" }` pour la projection explicite `America/Port-au-Prince`, tout en conservant `Date` et `Timestamp` alignés sur la même politique `timezone` afin d'éliminer le mélange UTC/local du Gate 5A).
  2. Dans `src/utils/dateNormalization.ts` étape 3d, ne retourner `resolveFallback(fallbackDate)` que lorsque les 3 parties sont numériques (`!isNaN(p1) && !isNaN(p2) && !isNaN(p3)`), afin que `"15-Jul-2026"` atteigne bien l'étape 3e (`parseTextDateToIsoDate`).
  3. Revalider les 4 suites (`dateNormalization.test.ts`, `BIFilterSynchronizationE2E.test.tsx`, `ForensicDateFilteringIntegrity.test.ts`, `Gate5B1QueryAndDateRemediation.test.ts`) avant de relancer le commit isolé.
