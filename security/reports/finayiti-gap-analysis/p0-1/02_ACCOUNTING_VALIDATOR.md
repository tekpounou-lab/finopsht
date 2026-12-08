# 02 — MODULE B : `AccountingValidator`

- **Statut :** `IMPLEMENTED` / `TESTED`
- **Fichier :** `src/domains/accounting/security/AccountingValidator.ts` (`L1-L280`)
- **Validations (`validateLedgerIntent` L64-L185) :**
  - Rejet de toute injection client de `status` (`CLIENT_STATUS_INJECTION_FORBIDDEN`), `date`/`transaction_date` (`CLIENT_DATE_INJECTION_FORBIDDEN`) et champs système (`isImmutable`, `isLocked`, `signerId`, `createdAt`, `updatedAt`, etc. → `CLIENT_SYSTEM_FIELD_FORBIDDEN`).
  - Cohérence `businessId` / `businessIdAlias` et présence `branchId`.
  - Devise strictement dans `["HTG", "USD"]` + correspondance `expectedCurrency`.
  - `amountCents` entier sûr strictement positif (`1..100_000_000_000`).
  - Équilibre `debit_amount_cents === credit_amount_cents === amountCents` et comptes débit/crédit distincts & autorisés.
  - Référence métier obligatoire (`MISSING_BUSINESS_REFERENCE`).
- **Reconstruction serveur (`buildOfficialLedgerEntry` L187-L228) :** force `status: "POSTED"`, `isImmutable: true`, `isLocked: true`, `signerId`, dates serveur UTC.
- **Contrepassation (`validateReversalIntent` L230-L280) :** inverse débit/crédit, exige `POSTED`/`LOCKED`, interdit double contrepassation.
