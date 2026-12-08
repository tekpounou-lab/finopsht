# 02 — AUDIT B : `AccountingValidator.ts`

- **Fichier :** `src/domains/accounting/security/AccountingValidator.ts` (`L1-L280`)
- **Verdict composant :** **`READY_WITH_LIMITATIONS`**

## 1. Contrôles Vérifiés (`PASS`)
- Rejet `NaN`, `Infinity`, flottants, négatifs, nul et dépassement `MAX_LEDGER_AMOUNT_CENTS` via `Number.isSafeInteger` (`L129-L139`).
- Équilibre strict `debit === credit === amountCents` (`L142-L157`), comptes non vides et distincts (`L160-L179`).
- Rejet de `status`, `date`, `transaction_date` et 11 champs système client (`L68-L93`).
- `buildOfficialLedgerEntry` (`L187-L228`) reconstruit `status: "POSTED"`, `isImmutable: true`, `isLocked: true`, `signerId` et dates serveur sans faire confiance au client.

## 2. Constats & Limitations
| ID | Gravité | Lignes | Preuve & Impact | Statut |
|---|---|---|---|---|
| **B-P1a** | **P1** | `L181-L185` | Vérifie la présence de `businessReference`, mais l'unicité d'une référence métier (anti-doublon inter-clés d'idempotence) n'est pas imposée au niveau validateur (doit être couverte par clé d'idempotence déterministe ou index/verrou en P0-2). | `PARTIAL` |
| **B-P1b** | **P1** | `L230-L280` (`validateReversalIntent`) | Bloque la contrepassation d'une écriture `REVERSED`, mais ne génère que la nouvelle écriture miroir : le futur endpoint P0-2 doit impérativement passer `originalTx.status = "REVERSED"` dans la même `runTransaction()`. | `PARTIAL` |
| **B-P2** | **P2** | `L68` | `rawClientPayload` est optionnel ; tout endpoint P0-2 doit obligatoirement passer `req.body` dans `rawClientPayload`. | `PARTIAL` |
