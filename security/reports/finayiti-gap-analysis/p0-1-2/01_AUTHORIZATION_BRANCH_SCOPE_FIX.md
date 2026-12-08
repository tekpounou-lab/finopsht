# 01 — Remédiation A-P1 : Portée succursale obligatoire (`BackendAuthorizationService.ts`)

## 1. Problème identifié (P0-1.1)

Lorsqu'un rôle limité à une succursale (`MANAGER`, `SUPERVISOR`, `HEAD_TELLER`, `SENIOR_TELLER`, `JUNIOR_TELLER`, `TELLER`) effectuait une opération d'écriture ou de trésorerie sans fournir `targetBranchId`, la vérification de succursale pouvait être contournée si `targetBranchId` était `undefined` ou vide.

## 2. Correction implémentée

Dans `src/domains/accounting/security/BackendAuthorizationService.ts` (`assertBranchScope`) :

- Pour toute opération autre que `"LEDGER_READ"`, si le rôle appartient à `BRANCH_SCOPED_ROLES` ou satisfait `isBranchScopedTellerRole(role)` :
  - L'absence ou la vacuité de `targetBranchId` lève désormais immédiatement `FinopsException("MISSING_BRANCH_SCOPE", ...)`.
  - Si `targetBranchId` est fourni, il doit correspondre à la succursale autorisée pour l'acteur (sinon rejet).
- Les rôles transversaux (`OWNER`, `ACCOUNTANT`, `SUPER_ADMIN`) conservent la possibilité d'opérer sans `targetBranchId` sur les écritures comptables transversales.
- `MASTER_HEAD_TELLER` et `HEAD_TELLER` restent explicitement bloqués sur `TRANSFER_APPROVE` et `TRANSFER_REJECT`.

## 3. Preuves de test

- `src/tests/unit/security/P01AccountingSecurityFoundations.test.ts` :
  - `A-P1: rejects branch-scoped roles missing targetBranchId on allowed write/cash/transfer ops` : PASS (`MANAGER`, `HEAD_TELLER`, `SENIOR_TELLER`, `JUNIOR_TELLER` rejetés sans `targetBranchId`).
  - Portée correspondante autorisée, succursale étrangère rejetée, rôles transversaux (`OWNER`, `ACCOUNTANT`) autorisés sans succursale.
