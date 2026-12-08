# 02 — AUDIT DES RÈGLES FIRESTORE CAISSES, COFFRES & SESSIONS

- **Fichier analysé :** `firestore.rules` (`L253-328`, `L1258-1319`)
- **Niveau de confiance :** Élevé (lecture directe des règles exactes).

---

## 1. Analyse Ligne par Ligne

### A. `cash_tills` (`L1259-1268`) & `cash_registers` (`L1270-1279`)
- **`allow get, list` (`L1260-1261`) :** `isTenantScoped(getBusinessId(resource.data))` — isolation tenant respectée.
- **`allow create` (`L1262`) :** `isSuperAdmin() || isTenantAdminOrManager(getBusinessId(request.resource.data))`.
  - **Faille (`T1-P0-01`) :** aucune vérification que `balance_cents == 0`, que `currency in ['HTG', 'USD']`, ni que `status == 'CLOSED'`. Un `MANAGER` peut créer un tiroir avec un solde initial arbitraire sans écriture GL.
- **`allow update` (`L1263-1266`) :** `isSuperAdmin() || isBranchScopedCashAuthorizedUpdate(resource.data, request.resource.data)`.
  - `isBranchScopedCashAuthorizedUpdate` (`L319-328`) vérifie uniquement la cohérence du `business_id` et du `branch_id`, et `isBranchScopedCashAuthorizedForBiz` (`L297-311`) autorise `junior_teller`, `senior_teller`, `head_teller`, `teller`, `manager`, `owner`, `admin`.
  - **Faille critique :** aucune clause `!request.resource.data.diff(resource.data).affectedKeys().hasAny(['balance_cents', 'currency', 'linked_account_code'])`. Un `JUNIOR_TELLER` peut modifier `balance_cents` directement via `updateDoc` !
- **`allow delete` (`L1267`) :** `isTenantAdminOrManager` sans vérifier `balance_cents == 0` ni `status == 'CLOSED'`.

### B. `branch_safes` (`L1281-1290`)
- **`allow create` (`L1284`) :** `isTenantAdminOrManager` — aucune validation `balance_cents == 0`.
- **`allow update` (`L1285-1288`) :** `canAdminUpdateSameTenantDoc` — un `MANAGER`/`ADMIN`/`OWNER` peut modifier `balance_cents` directement sans transfert ni GL.

### C. `till_sessions` (`L1292-1301`)
- **`allow create` (`L1295`) & `allow update` (`L1296-1299`) :** `isBranchScopedCashAuthorized` / `isBranchScopedCashAuthorizedUpdate`. Un teller peut créer/clôturer/modifier une session (`opening_balance_cents`, `actual_closing_cents`, `status: 'CLOSED_MATCHED'`) directement côté client en contournant `POST /api/cash/sessions/close` et `POST /api/cash/sessions/reopen`.

### D. Collections déjà verrouillées (Modèle de référence)
- `internal_transfers` (`L1303-1307`) : `allow create, update, delete: if false;` (Admin SDK uniquement).
- `teller_transactions` (`L1309-1313`) : `allow create, update, delete: if false;` (Admin SDK uniquement).
- `customer_transfers` (`L1315-1319`) : `allow create, update, delete: if false;` (Admin SDK uniquement).
- `forensic_logs` (`L643-648`) : `allow create, update, delete: if false;` (Admin SDK uniquement).
