# FINOPS ERP — GATE 5B-1 : PROPOSED FIRESTORE INDEX CHANGES (PREPARATION ONLY)

**Statut :** `PROPOSAL ONLY — firestore.indexes.json NOT MODIFIED, NO PRODUCTION DEPLOYMENT`  
**Date :** `2026-12-14`  
**SHA de référence :** `d7408d11a87592a98c3a417bf7167fc1c1e084d7`  
**Base Firestore cible :** `finopsht` / `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`  
**Base actuelle vérifiée :** `43` index composites uniques (`43/43 READY` au Gate 4C2B-R2C, `0` doublon)

---

## 1. Objectif

Documenter, après les corrections de code du Gate 5B-1, les index composites Firestore réellement nécessaires pour éliminer les fallbacks bornés côté client et couvrir les collections secondaires encore non indexées.

**Rappel impératif :** Aucune modification de `firestore.indexes.json` et aucun déploiement Production n'ont été effectués dans le Gate 5B-1.

---

## 2. Vérification d'absence de doublon avec les 43 index existants

Chaque proposition ci-dessous a été comparée champ par champ (collection, `queryScope`, ordre, direction `ASCENDING`/`DESCENDING`) aux `43` définitions actuellement présentes dans `firestore.indexes.json` :
- **Doublons avec les 43 index existants :** `0`
- **Doublons internes à cette proposition :** `0`
- **Total projeté après adoption future :** `43 + 9 = 52` index composites uniques (ou `43 + 3 = 46` si l'on limite le premier lot aux 3 index prioritaires `HIGH`).

---

## 3. Index proposés — Lot prioritaire (`HIGH` — élimine les fallbacks actifs du Gate 5B-1)

| # | Collection | Scope | Champs (ordre & direction) | Requête consommatrice (fichier & lignes) | Justification |
|---|---|---|---|---|---|
| P-01 | `attendance_logs` | `COLLECTION` | `business_id ASCENDING`, `employeeId ASCENDING`, `date DESCENDING` | `src/repositories/AttendanceRepository.ts:389-396, 413-432` | Élimine le fallback sur `CICAgJim14AK` lorsque `employeeId` est filtré sur `attendance_logs` (actuellement seul `attendance_records` possède cet index). |
| P-02 | `daily_exchange_rate_grids` | `COLLECTION` | `businessId ASCENDING`, `effectiveDate DESCENDING` | `src/repositories/CurrencyRateRepository.ts:248-254, 349-355` | Élimine le fallback borné (`limit(120)`) pour la récupération/héritage du dernier taux de change actif (`effectiveDate <= / < todayStr`). |
| P-03 | `daily_exchange_rate_grids` | `COLLECTION` | `businessId ASCENDING`, `effectiveDate ASCENDING` | `src/repositories/CurrencyRateRepository.ts:857-863` | Élimine le fallback borné (`limit(366)`) pour `getRatesForPeriod(startDate, endDate)`. |

---

## 4. Index proposés — Lot complémentaire (`MEDIUM` — collections secondaires auditées au Gate 5A)

| # | Collection | Scope | Champs (ordre & direction) | Requête consommatrice (fichier & lignes) | Justification |
|---|---|---|---|---|---|
| P-04 | `analytics_snapshots` | `COLLECTION` | `business_id ASCENDING`, `generatedAt DESCENDING` | `src/repositories/AnalyticsRepository.ts:35-40` | Requête `AnalyticsSnapshotRepository.getLatest()` (schéma canonique `business_id`). |
| P-05 | `analytics_snapshots` | `COLLECTION` | `businessId ASCENDING`, `generatedAt DESCENDING` | `src/repositories/AnalyticsRepository.ts:43-48` | Fallback legacy `AnalyticsSnapshotRepository.getLatest()` (`businessId`). |
| P-06 | `analytics_snapshots` | `COLLECTION` | `business_id ASCENDING`, `periodKey ASCENDING` | `src/repositories/AnalyticsRepository.ts:97-102` | Requête par plage `listByPeriodRange()` (`periodKey >= start && <= end`). |
| P-07 | `teller_transactions` | `COLLECTION` | `business_id ASCENDING`, `till_id ASCENDING`, `business_date ASCENDING` | `src/domains/cash/services/TellerTransactionEngine.ts:543-549` | Filtrage des mouvements de caisse par tiroir et plage `business_date`. |
| P-08 | `customer_transfers` | `COLLECTION` | `business_id ASCENDING`, `created_at DESCENDING` | `src/repositories/CustomerTransferRepository.ts:64-69` | Liste des transferts clients récents (`getRecent`). |
| P-09 | `enterprise_incidents` | `COLLECTION` | `businessId ASCENDING`, `status ASCENDING`, `createdAt DESCENDING` | `src/modules/admin/AdminRepository.ts:93-98` | Incidents actifs (`status in ["OPEN", "INVESTIGATING"]`, tri `createdAt DESC`). |

---

## 5. Blocs JSON prêts pour une future Gate 5B-2 (après autorisation explicite)

```json
[
  {
    "collectionGroup": "attendance_logs",
    "queryScope": "COLLECTION",
    "fields": [
      { "fieldPath": "business_id", "order": "ASCENDING" },
      { "fieldPath": "employeeId", "order": "ASCENDING" },
      { "fieldPath": "date", "order": "DESCENDING" }
    ]
  },
  {
    "collectionGroup": "daily_exchange_rate_grids",
    "queryScope": "COLLECTION",
    "fields": [
      { "fieldPath": "businessId", "order": "ASCENDING" },
      { "fieldPath": "effectiveDate", "order": "DESCENDING" }
    ]
  },
  {
    "collectionGroup": "daily_exchange_rate_grids",
    "queryScope": "COLLECTION",
    "fields": [
      { "fieldPath": "businessId", "order": "ASCENDING" },
      { "fieldPath": "effectiveDate", "order": "ASCENDING" }
    ]
  }
]
```

*(Les 6 index complémentaires P-04 à P-09 pourront être inclus dans le même lot ou séparés selon la validation de la Gate 5B-2.)*

---

## 6. Prochaine étape recommandée

Soumettre cette proposition à validation avant toute modification de `firestore.indexes.json` et tout déploiement contrôlé (`--only firestore:indexes --project finopsht`).
