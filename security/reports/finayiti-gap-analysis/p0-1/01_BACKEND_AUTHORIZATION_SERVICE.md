# 01 — MODULE A : `BackendAuthorizationService`

- **Statut :** `IMPLEMENTED` / `TESTED`
- **Fichier :** `src/domains/accounting/security/BackendAuthorizationService.ts` (`L1-L263`)
- **Réutilisation :** `AuthenticatedUser` & `isInvalidTenantId` (`serverAuthMiddleware.ts`), `canApproveInternalTransferRole`, `canOperateCashTill`, `canSuperviseTillLifecycleRole`, `isBranchScopedTellerRole`, `isKnownSystemRole`, `normalizeRole` (`operationalProfilePolicy.ts`).
- **Contrôles appliqués (`authorize` L111-L197) :**
  - Rejet non authentifié (`UNAUTHENTICATED`), compte suspendu/révoqué (`USER_INACTIVE`), rôle inconnu (`FORBIDDEN_ROLE`).
  - Rejet tentative d'escalade client via `claimedRole` (`PRIVILEGE_ESCALATION_DETECTED`) ou `claimedBusinessId` (`TENANT_ISOLATION_VIOLATION`).
  - Isolation tenant stricte (`FORBIDDEN_TENANT_ACCESS`) et portée succursale (`FORBIDDEN_BRANCH_ACCESS`).
  - `AUDITOR` strictement lecture seule (`LEDGER_READ` uniquement).
  - Politique FINOPS P2 : `MASTER_HEAD_TELLER`, `HEAD_TELLER`, `SENIOR_TELLER`, `JUNIOR_TELLER` refusés sur `TRANSFER_APPROVE` / `TRANSFER_REJECT`.
  - Séparation Maker-Checker (`MAKER_CHECKER_VIOLATION` si `initiatorUid === actor.uid`).
