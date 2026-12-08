# 05 — Contrat du validateur comptable (`AccountingValidator.ts` — B-P1a & B-P2)

## 1. Objet

Clarifier et verrouiller par contrat explicite les frontières de responsabilité entre le validateur pur (`AccountingValidator`) et la couche transactionnelle des futurs endpoints P0-2 :

1. **B-P1a — Unicité de `businessReference`** :
   - `AccountingValidator.validateLedgerIntent` exige une `businessReference` non vide (`MISSING_BUSINESS_REFERENCE`).
   - L'unicité inter-requêtes (deux clés d'idempotence distinctes portant la même `businessReference` au sein d'un même tenant et d'une même opération) ne peut pas être garantie par un validateur pur sans état : elle relève d'un verrou transactionnel Firestore dédié lors de P0-2.
   - Contrat exporté dans `AccountingValidator.ts` :
     ```ts
     export const BUSINESS_REFERENCE_UNIQUENESS_CONTRACT =
       "ENFORCED_BY_P0_2_ATOMIC_TRANSACTION_PER_TENANT_OPERATION_REFERENCE";
     ```

2. **B-P2 — Champ `rawClientPayload`** :
   - `rawClientPayload` reste optionnel sur `validateLedgerIntent` afin de préserver la rétrocompatibilité avec les appels internes système (comme `validateReversalIntent`).
   - Les futurs endpoints HTTP P0-2 devront transmettre le payload brut client lorsque la détection d'injection de champs protégés (`status`, `isImmutable`, `isLocked`, `signerId`, etc.) est requise au périmètre API.

## 2. Preuves de test

- `src/tests/unit/security/P01AccountingSecurityFoundations.test.ts` (`B-P1a & B-P2`) : PASS (export exact de `BUSINESS_REFERENCE_UNIQUENESS_CONTRACT`, rejet d'une `businessReference` vide/blanche, acceptation de l'omission de `rawClientPayload`).
