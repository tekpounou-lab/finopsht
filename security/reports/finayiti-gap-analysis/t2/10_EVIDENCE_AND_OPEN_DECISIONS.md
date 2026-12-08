# 10 — PREUVES, CONFIANCE & DÉCISIONS OUVERTES (PHASE T2)

## 1. Preuves Vérifiées (`CONFIRMED`)
- Inventaire exact réalisé par recherche exhaustive (`Select-String`) et lecture ciblée de :
  - `firestore.rules` (`L253-328`, `L1258-1321`, `L1452-1458`)
  - `src/components/DashboardShell.tsx` (`L424-436`)
  - `src/repositories/EmployeeReceivableRepository.ts` (`L123-152`)
  - `src/repositories/PayrollRepository.ts` (`L659`, `L717-730`, `L799-810`)
  - `src/repositories/LedgerRepository.ts` (`L196-248`, `L320-323`, `L392`, `L462`, `L505`, `L552`)
  - `src/domains/cash/services/ServerInternalTransferEngine.ts` (`L690-775`, `L892`)
  - `src/domains/cash/services/TillSessionAdminService.ts` (`L1-90`, `L164`, `L172`)
  - `src/domains/cash/services/TillSessionDomain.ts` (`L129-140`, `L641-655`, `L798`)
  - `src/types.ts` (`L429-522`), `src/types/cashManagement.ts` (`L1-271`)

## 2. Éléments Non Vérifiés (`NOT_VERIFIED`)
- Liste complète des composants UI appelant `CashManagementRepository.saveTill/updateTill/saveSafe/updateSafe` (nécessaire avant d'activer `if false` sur `cash_tills`/`branch_safes` en Phase P0-3/P0-4).
- Existence éventuelle de données historiques en Production présentant un écart entre `balance_cents` et `ledger_transactions` (non consulté par Stop-Gate Production).

## 3. Décisions Ouvertes Nécessitant Validation avant Implémentation
1. **Ouverture de session (`till_sessions`) :** confirmer si `/api/cash/sessions/open` doit être créé dès P0-4 pour verrouiller `till_sessions` en `if false;` dans `firestore.rules`, ou différé à P1.
2. **Suppression de `ledger_transactions` (`batchDeleteTransactions` / `cleanOrphanTransactions` dans `LedgerRepository.ts:505,552`) :** confirmer le remplacement par une route SuperAdmin serveur ou l'archivage immuable (aucune suppression physique).
3. **Comptes `1910` / `2910` :** confirmer le maintien du mapping FINOPS (`1910` = transit virements, `2910` = écarts de caisse) vs ventilation analytique `2910-HTG` / `2910-USD`.
