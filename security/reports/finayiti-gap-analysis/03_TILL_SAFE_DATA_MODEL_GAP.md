# 03 — GAP ANALYSIS : MODÈLE DE DONNÉES CAISSES & COFFRES (Modules 1 & 2)

## 1. Typologie des Contenants (`CashTill` vs `BranchSafe` vs `main_safe`)

| Exigence FINAYITI | État FINOPS (`src/types/cashManagement.ts`) | Écart identifié |
|---|---|---|
| `teller_till` (assigné à un agent, mono-devise, plafond d'encaisse) | `CashTill` (`L3-24`, collection `cash_tills`) avec `assigned_teller_id`, `branch_id`, `currency: "HTG" \| "USD"`, `linked_account_code`, `active_session_id`. | `max_limit_cents` absent de l'interface `CashTill` ; `type` vaut `"TILL"` au lieu de `"teller_till"`. |
| `branch_safe` (coffre succursale, responsable Head Teller, mono-devise) | `BranchSafe` (`L26-48`, collection `branch_safes`) avec `branch_id`, `currency`, `min_limit_cents`, `max_limit_cents`, `manager_id`. | Utilise `manager_id` plutôt qu'un champ explicite `head_teller_id`. |
| `main_safe` (coffre central siège) | **Non implémenté** en tant que type distinct (`BranchSafe.type?: "SAFE"`). | Absence de `safe_scope: "BRANCH" \| "MAIN"` (ou `is_main_safe`) empêchant de modéliser formellement le coffre central et ses flux STS centraux. |

## 2. Statuts & Cycle de Vie

- **Sur `CashTill.status` (`L19`) :** `"OPEN" | "CLOSED" | "CLOSURE_REQUESTED" | "LOCKED"` (vs FINAYITI `active`, `pending_closure`, `closed`, `suspended`).
- **Sur `BranchSafe.status` (`L44`) :** `"ACTIVE" | "LOCKED" | "SUSPENDED"`.
- **Sur `TillSession.status` (`L56-63`) :** `"ACTIVE" | "CLOSURE_REQUESTED" | "PENDING_APPROVAL" | "CLOSED_MATCHED" | "CLOSED_DISCREPANCY" | "CLOSED" | "REOPENED"`.
- **Écart :** Les transitions entre `OPEN`, `CLOSURE_REQUESTED`, `CLOSED` et `LOCKED` sont partiellement réparties entre `TillSessionDomain.ts` et `firestore.rules` (`isBranchScopedCashAuthorizedUpdate`), sans machine à états centralisée côté règles Firestore empêchant un client autorisé de forcer `balance_cents` lors d'un `update` sur `cash_tills` ou `branch_safes`.
