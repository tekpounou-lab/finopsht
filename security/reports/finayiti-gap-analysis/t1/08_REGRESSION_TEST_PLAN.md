# 08 — PLAN DE TESTS DE NON-RÉGRESSION P0 (À EXÉCUTER LORS DE LA REMÉDIATION)

## 1. Tests Existants Identifiés (Répertoire `src/tests/`)
- `src/tests/unit/cash/ServerInternalTransferEngine.test.ts`
- `src/tests/unit/cash/ServerInternalTransferApiRoutes.test.ts`
- `src/tests/unit/cash/TransferPayoutEngineConcurrency.test.ts`
- `src/tests/unit/security/PhaseD2TillProvisioningSecurity.test.ts`
- `src/tests/unit/security/PhaseD3TillClosureSecurityAndIntegrity.test.ts`
- `src/tests/unit/security/PhaseD4B24RulesHardening.test.ts`
- `src/tests/unit/security/RbacStep3MasterHeadTellerSecurity.test.ts`
- `src/tests/integration/FirestoreRulesIntegrity.test.ts`
- `src/tests/emulator/firestoreRules.test.ts`

## 2. Nouveaux Tests Obligatoires à Ajouter (Sur Émulateur `demo-finopsht-emulator`)

| ID | Scénario de test | Résultat attendu |
|---|---|---|
| **T1-TEST-01** | `updateDoc` direct sur `cash_tills` modifiant `balance_cents` (par Teller ou Manager) | `PERMISSION_DENIED` |
| **T1-TEST-02** | `setDoc` création `cash_tills` / `branch_safes` avec `balance_cents > 0` | `PERMISSION_DENIED` |
| **T1-TEST-03** | `updateDoc` direct sur `branch_safes` modifiant `balance_cents` | `PERMISSION_DENIED` |
| **T1-TEST-04** | `setDoc` direct sur `ledger_transactions` par `EMPLOYEE` / `JUNIOR_TELLER` | `PERMISSION_DENIED` |
| **T1-TEST-05** | `updateDoc` sur une écriture `ledger_transactions` `POSTED` ou `LOCKED` | `PERMISSION_DENIED` |
| **T1-TEST-06** | Création GL serveur avec débit/crédit déséquilibré ou montant négatif | Rejet HTTP `400` |
| **T1-TEST-07** | Création GL ou transfert inter-tenant | Rejet HTTP `403` / `PERMISSION_DENIED` |
| **T1-TEST-08** | Devise incohérente (`USD` vers caisse `HTG`) | Rejet serveur |
| **T1-TEST-09** | Double soumission idempotente (`idempotencyKey` identique) sur transfert / clôture | 1 seule écriture GL & 1 seul mouvement `balance_cents` |
| **T1-TEST-10** | Concurrence simultanée sur solde insuffisant | Au plus 1 transaction réussie, 0 solde négatif |
| **T1-TEST-11** | Annulation / contrepassation cohérente + réconciliation projection `balance_cents` vs GL | Écart = `0` |
