# 05 — Revue du validateur comptable (`AccountingValidator.ts`)

- **Constats initiaux :** `B-P1a`, `B-P2`
- **Fichier et lignes examinés :** `src/domains/accounting/security/AccountingValidator.ts` (`L1-343`)

---

## 1. Contrôles vérifiés

1. **Contrat explicite `BUSINESS_REFERENCE_UNIQUENESS_CONTRACT` (`L9-17`) :**
   - Exporté : `"ENFORCED_BY_P0_2_ATOMIC_TRANSACTION_PER_TENANT_OPERATION_REFERENCE"`.
   - Documente explicitement que `AccountingValidator` vérifie la syntaxe/présence de `businessReference` (`MISSING_BUSINESS_REFERENCE`, `L208-215`) mais ne garantit pas l'unicité inter-requêtes sans verrou transactionnel Firestore en P0-2.
2. **Validation montants, devises et partie double (`L126-205`) :**
   - Devises restreintes à `HTG` et `USD` (`ALLOWED_FINANCIAL_CURRENCIES`, `L6`).
   - Montants en centimes entiers sûrs (`Number.isSafeInteger`, `> 0`, `<= MAX_LEDGER_AMOUNT_CENTS = 100_000_000_000`, `L7, L145-155`).
   - Équilibre strict `debitCents === creditCents === amountCents` (`L158-176`).
   - Comptes débit/crédit obligatoires, distincts (`IDENTICAL_DEBIT_CREDIT_ACCOUNTS`), et filtrés par `allowedAccountCodes` si fourni (`L178-205`).
3. **Protection contre l'injection de champs système (`L19-31, L79-105`) :**
   - Bloque `status`, `date`, `transaction_date`, et `CLIENT_FORBIDDEN_SYSTEM_FIELDS` (`isImmutable`, `isLocked`, `signerId`, `createdAt`, `updatedAt`, `createdBy`, `approvedBy`, `variance_ledger_tx_id`, etc.) lorsque `rawClientPayload` est fourni.
   - `rawClientPayload` reste optionnel pour permettre les appels internes comme `validateReversalIntent`.
4. **Validation de contrepassation (`L283-343`) :**
   - Vérifie `orig.business_id === businessId`, `status === "POSTED" || "LOCKED"`, interdit `isReversal` (`DOUBLE_REVERSAL_FORBIDDEN`), exige `reason`, et inverse `debit_account_code` / `credit_account_code`.

---

## 2. Garanties obligatoires imposées aux futurs endpoints P0-2

| Exigence | Responsabilité P0-2 dans `runTransaction` | Statut |
|---|---|---|
| **Unicité `businessReference`** | Créer/lire un document verrou déterministe par `(businessId, operationType, businessReference)` avant écriture comptable. | **À implémenter en P0-2** |
| **Transmission `rawClientPayload`** | Transmettre systématiquement le corps JSON brut HTTP dans `rawClientPayload` lors des appels `validateLedgerIntent`. | **À implémenter en P0-2** |
| **Plan comptable (`allowedAccountCodes`)** | Fournir `allowedAccountCodes` issu du tenant pour rejeter les comptes inconnus. | **À implémenter en P0-2** |
