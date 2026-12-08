# 09 — GAP ANALYSIS : DEVISES, TAUX DE CHANGE & FUSEAU HORAIRE (Modules 10 & 11)

## 1. Devises & Taux de Change (`src/repositories/CurrencyRateRepository.ts`)
- **Contenants mono-devises (`IMPLEMENTED_VERIFIED`) :** `CashTill.currency` et `BranchSafe.currency` sont strictement typés `"HTG" | "USD"` (`src/types/cashManagement.ts:1`).
- **Grille journalière (`DailyExchangeRateGrid`, `CurrencyRateRepository.ts:77-90`) :** gère `ACHAT_CLIENT`, `VENTE_CLIENT`, `ACHAT_ENVOIE`, `VENTE_ENVOIE`, `BRH`, `CANADA`, `EURO` avec `effectiveDate` (YYYY-MM-DD heure Haïti).
- **Mécanisme de fallback (`auto_inherited`) :** `is_inherited: boolean` et `source: "auto_inherited"` existent (`L69`, `L81-82`).
  - *Écart / Risque :* l'absence de blocage ou d'alerte explicite si un taux hérité est utilisé plusieurs jours de suite peut entraîner des conversions FX sur un taux obsolète.
- **Paramètres financiers (`IMPLEMENTED_PARTIAL`) :** `min_limit_cents` et `max_limit_cents` existent sur `BranchSafe`, mais `max_limit_cents` manque sur `CashTill` et `discrepancy_threshold` manque dans `company_settings`.

## 2. Fuseau Horaire (`src/utils/dateUtils.ts`)
- **Stockage canonique UTC (`IMPLEMENTED_VERIFIED`) :** les documents utilisent `new Date().toISOString()` et `FieldValue.serverTimestamp()`.
- **Convention Haïti UTC-5 permanent (`IMPLEMENTED_PARTIAL`) :**
  - `getHaitiDateString` (`src/utils/dateUtils.ts:28-31`) utilise `timeZone: "America/Port-au-Prince"` (IANA).
  - *Écart :* selon la base tzdb du runtime Node/navigateur, `America/Port-au-Prince` peut appliquer des règles historiques/saisonnières DST au lieu d'un décalage **UTC-5 permanent fixe** (`UTC - 5h`) exigé par la spécification métier FINAYITI.
  - *Recommandation :* documenter ou aligner `getHaitiDateString` sur un décalage fixe `-05:00` sans DST pour les bornes journalières et l'auto-clôture EOD.
