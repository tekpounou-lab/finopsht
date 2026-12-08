# 00 — P0 EXECUTIVE SUMMARY (PHASE T1)

- **Date :** 2026-12-07
- **Repository :** `tekpounou-lab/finopsht` (`main` @ `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`)
- **Modifications préexistantes préservées :** `package.json`, `package-lock.json`
- **Périmètre :** Audit technique strictement READ-ONLY des risques P0 (`balance_cents` et `ledger_transactions`). Aucun code applicatif, aucune règle Firestore et aucune donnée Production n'ont été modifiés.

---

## 1. Synthèse des Constats P0 Confirmés

| ID | Gravité | Cible | Constat technique vérifié |
|---|---|---|---|
| **T1-P0-01** | **CRITICAL** | `firestore.rules:1259-1290` (`cash_tills`, `cash_registers`, `branch_safes`, `till_sessions`) | **Mutation directe de `balance_cents` autorisée côté Client SDK :** `cash_tills` (`L1263-1266`) utilise `isBranchScopedCashAuthorizedUpdate`, qui autorise tout teller de la branche (`junior_teller`, `senior_teller`, `head_teller`, `teller`) à modifier n'importe quel champ (y compris `balance_cents`, `status`, `currency`, `assigned_teller_id`) sans restriction `diff().affectedKeys()` et sans écriture GL. `branch_safes` (`L1285-1288`) autorise `canAdminUpdateSameTenantDoc` sans protéger `balance_cents`. À la création (`L1262`, `L1284`), aucun contrôle `balance_cents == 0` n'existe. |
| **T1-P0-02** | **CRITICAL** | `firestore.rules:1452-1458` (`ledger_transactions`) | **Création directe d'écritures GL autorisée à tout membre non-auditeur :** `allow create` (`L1455`) autorise `isNonAuditorTenantMember(getBusinessId(request.resource.data))` — y compris `EMPLOYEE` ou `JUNIOR_TELLER` — sans validation serveur de l'équilibre débit/crédit, de la devise, du statut `POSTED`/`LOCKED` ou de la référence caisse. |
| **T1-P0-03** | **HIGH** | `DashboardShell.tsx:431`, `EmployeeReceivableRepository.ts:145`, `PayrollRepository.ts:719,801`, `LedgerRepository.ts:237` | **Producteurs client SDK directs sur `ledger_transactions` :** plusieurs flux métier (y compris un composant UI `DashboardShell.tsx:431`) écrivent directement dans `ledger_transactions` via le Client SDK au lieu d'un endpoint serveur Admin SDK. |
| **T1-P0-04** | **HIGH** | `TillSessionDomain.ts:129-140` (`activeTillLocks`) | **Verrou en mémoire non distribué :** `activeTillLocks = new Set<string>()` ne protège pas contre la concurrence entre deux instances serverless Vercel distinctes (bien que les transactions Firestore `runTransaction` et `idempotency_keys` assurent la cohérence atomique là où ils sont utilisés). |
| **T1-P0-05** | **MEDIUM** | `CashTransferEngine.ts:684-715`, `TellerTransactionEngine.ts:475-477` | **Double voie Client/Admin pour `balance_cents` :** les moteurs serveur Admin SDK (`ServerInternalTransferEngine`, `ServerTransferIntakeEngine`, `ServerTransferPayoutEngine`, `TillSessionAdminService`) sont transactionnels, mais les anciens moteurs client SDK contiennent encore des mutations `balance_cents`. |

---

## 2. Architecture Recommandée

1. **Source de vérité des soldes (Option A2 — Projection comptable contrôlée) :** conserver `balance_cents` comme projection atomique maintenue exclusivement par le backend Admin SDK (avec réconciliation périodique et à la clôture via `TillSessionDomain.ts:652`), et **interdire toute création/modification client de `balance_cents` et `till_sessions` financières dans `firestore.rules`**.
2. **Création des écritures GL (Option B1/B2 hybride) :** migrer progressivement les producteurs client restants (`DashboardShell.tsx`, `EmployeeReceivableRepository`, `PayrollRepository`, `LedgerRepository`) vers des endpoints backend Admin SDK, puis verrouiller `ledger_transactions` (`allow create, update, delete: if false`) dans `firestore.rules`.
