# 09 — PREUVES, CONFIANCE & ÉLÉMENTS NON VÉRIFIÉS (PHASE T1)

## 1. Base de Preuves Vérifiées
- **Règles Firestore :** lecture directe de `firestore.rules` (`L253-328`, `L643-655`, `L1258-1321`, `L1452-1458`).
- **Moteurs & Services :** lecture directe de `ServerInternalTransferEngine.ts` (`L1-140`, `L690-775`), `TillSessionDomain.ts` (`L1-140`, `L641-655`, `L786-798`), `TillSessionAdminService.ts` (`L1-90`), `LedgerRepository.ts` (`L195-255`), `cashAccountMapping.ts` (`L1-80`), `src/types.ts` (`L429-535`), `src/types/cashManagement.ts` (`L1-271`).
- **Recherche exhaustive :** `Select-String` sur `balance_cents` et `ledger_transactions` à travers `src/`, `server.ts`, `functions/`.

## 2. Éléments Non Exécutés / Non Vérifiés Durant T1 (Périmètre Read-Only)
- Aucun test d'écriture/attaque n'a été exécuté sur Production (interdit par Stop-Gate Production).
- Les tests d'intégration Firestore Rules existants n'ont pas été modifiés ni relancés durant T1 (l'audit T1 reposant sur l'inspection statique du code et des règles).
- L'impact exact de la suppression de `allow create` client sur `DashboardShell.tsx:431`, `EmployeeReceivableRepository.ts:145` et `PayrollRepository.ts:719,801` nécessitera une vérification runtime sur émulateur lors de la phase de remédiation.
