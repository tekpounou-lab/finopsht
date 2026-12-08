# 07 — GAP ANALYSIS : CLÔTURES, ÉCARTS & RÉCONCILIATION (Module 7)

## 1. Comptage Physique, Écarts & Double Clôture
- **Calcul d'écart :** `discrepancy_cents = actual_closing_cents - expected_closing_cents` (`src/types/cashManagement.ts:87`, `TillSessionDomain.ts`), avec `denomination_breakdown` HTG (`1000..1`) et USD (`100..1`) validé côté domaine (`L79-85`).
- **Prévention de double clôture :** `TillSessionDomain.ts:129-140` (`activeTillLocks`) + vérification du statut de session dans `POST /api/cash/sessions/close` (`server.ts:918`). Point d'attention : `activeTillLocks` est en mémoire locale ; en environnement serverless multi-instances (Vercel), le verrou transactionnel Firestore fait foi.

## 2. Comptes de Transit : Divergence `1910` / `2910`
- **FINAYITI :** `1910` = Transit Écart HTG, `2910` = Transit Écart USD.
- **FINOPS (`cashAccountMapping.ts:19-34`, `TillSessionDomain.ts:786`) :**
  - `1910` = *Transit Virement Interne de Fonds (STT, TTS, STS)*
  - `2910` = *Compte d'Attente Écarts de Caisse (Shortage / Overage)* pour les deux devises.
- **Risque :** Confusion comptable si les équipes attendent une ventilation HTG/USD sur `1910`/`2910`. Recommandation : conserver le plan comptable FINOPS existant et, si besoin, créer des sous-comptes analytiques `2910-HTG` / `2910-USD` sans toucher à `1910`.

## 3. Seuil de Tolérance & Auto-Clôture EOD
- **`discrepancy_threshold` :** Absent dans le domaine cash (`NOT_IMPLEMENTED`).
- **`auto_close_till_eod` / `auto_close_all_tills_eod` :** Aucune Cloud Function planifiée ni cron serveur trouvé (`NOT_IMPLEMENTED`).
