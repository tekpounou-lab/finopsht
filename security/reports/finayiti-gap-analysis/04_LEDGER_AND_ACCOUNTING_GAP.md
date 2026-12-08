# 04 — GAP ANALYSIS : GRAND LIVRE & COMPTABILITÉ (Module 3)

## 1. Solde Stocké vs Zéro Solde Stocké
- **Spécification FINAYITI :** le solde ne doit jamais être stocké comme champ numérique modifiable dans `tills` ; il doit être calculé dynamiquement depuis `ledger_entries` (`get_till_balance`).
- **Implémentation réelle FINOPS :**
  - `CashTill.balance_cents` (`src/types/cashManagement.ts:16`) et `BranchSafe.balance_cents` (`L39`) sont **stockés** et **mutés** directement par :
    - `ServerInternalTransferEngine.ts` (`L738`, `L745`, `L754`, `L761`)
    - `ServerTransferIntakeEngine.ts` (`L363`)
    - `ServerTransferPayoutEngine.ts` (`L345`)
    - `TellerTransactionEngine.ts` (`L475`, `L477`)
    - `CashTransferEngine.ts` (`L684`, `L697`, `L708`, `L715`)
    - `TillSessionDomain.ts` (`L798`)
  - **Garde-fou existant :** `TillSessionDomain.ts:652` vérifie `till.balance_cents !== expectedClosingCents` lors de la clôture, bloquant toute divergence entre le solde stocké et la somme `opening_balance_cents + inflows - outflows`.

## 2. Risques de Désynchronisation & Firestore Rules
- **`ledger_transactions` (`firestore.rules:1452-1458`) :** `allow create` autorise tout membre non-auditeur (`isNonAuditorTenantMember`) à créer directement une écriture GL depuis le client SDK. C'est un écart P0 par rapport à l'immutabilité attendue d'un Grand Livre bancaire.
- **`cash_tills` (`L1259-1268`) & `branch_safes` (`L1281-1290`) :** autorisent des mises à jour client (`isBranchScopedCashAuthorizedUpdate`, `canAdminUpdateSameTenantDoc`) sans bloquer explicitement la modification directe de `balance_cents` côté règles Firestore.
- **`teller_transactions` (`L1309-1313`) & `internal_transfers` (`L1303-1307`) :** correctement verrouillés (`allow create, update, delete: if false` — Admin SDK uniquement).

## 3. Plan Comptable Trésorerie (`src/domains/cash/validation/cashAccountMapping.ts`)
- `1010` : Caisse HTG Guichet / `1020` : Caisse USD Guichet
- `1015` : Coffre-Fort Principal HTG / `1025` : Coffre-Fort Principal USD
- `1110` / `1120` : Banque HTG / USD
- `1910` : **Transit Virement Interne de Fonds (STT, TTS, STS)**
- `1920` : Compte de Liaison Change FX
- `2400` : Compte d'Attente Transferts à Payer
- `2910` : **Compte d'Attente Écarts de Caisse (Shortage / Overage)**
- `4120` / `6120` : Gains / Pertes de Change FX
