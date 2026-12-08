# 01 — Revue d'autorisation et de portée succursale (`BackendAuthorizationService.ts`)

- **Constat initial :** `A-P1`
- **Fichier et lignes examinés :** `src/domains/accounting/security/BackendAuthorizationService.ts` (`L1-318`)

---

## 1. Contrôles vérifiés

1. **`targetBranchId` absent, vide ou espaces uniquement (`L292-317`) :**
   - `assertBranchScope` vérifie `operation !== "LEDGER_READ" && (BRANCH_SCOPED_ROLES.has(role) || isBranchScopedTellerRole(role))`.
   - `BRANCH_SCOPED_ROLES` couvre `MANAGER`, `SUPERVISOR`, `HEAD_TELLER`, `SENIOR_TELLER`, `JUNIOR_TELLER`, `TELLER` (`L99-106`).
   - `!targetBranchId || !targetBranchId.trim()` lève `FinopsException("MISSING_BRANCH_SCOPE", ...)` (`L304-309`).
   - La comparaison `actorBranch !== targetBranchId.trim()` lève `FORBIDDEN_BRANCH_ACCESS` (`L310-316`).
2. **Identité serveur vs champs client (`L117-182`) :**
   - L'autorisation repose sur `actor` (`uid`, `role`, `business_id`, `isSuperAdmin`).
   - `claimedRole !== role` lève `PRIVILEGE_ESCALATION_DETECTED` (`L143-151`).
   - `claimedBusinessId !== targetBusinessId` lève `TENANT_ISOLATION_VIOLATION` (`L160-170`).
   - Rôles inconnus rejetés fail-closed (`L135-140`).
   - Statuts inactifs (`SUSPENDED`, `DISABLED`, `INACTIVE`, `REVOKED`, `BLOCKED`, `TERMINATED`) rejetés (`L47-54, L122-130`).
3. **Restrictions `MASTER_HEAD_TELLER` / `HEAD_TELLER` (`L255-264`) :**
   - `TRANSFER_APPROVE` et `TRANSFER_REJECT` appellent `canApproveInternalTransferRole(role)` — les deux rôles restent strictement refusés.

---

## 2. Écarts / Limites identifiés

| ID | Description | Scénario d'exploitation potentiel | Gravité | Statut |
|---|---|---|---|---|
| **A-13-1** | `assertBranchScope` est ignoré pour `LEDGER_READ` (`L299`). Un rôle branch-scoped appelant un futur endpoint de lecture sans filtrage succursale dans le handler pourrait lire d'autres succursales du même tenant. | Lecture inter-succursales si un endpoint P0-2 `LEDGER_READ` omet le filtre `actor.branch_id`. | **P2** | **PARTIAL** |
| **A-13-2** | `targetBranchId.trim()` (`L304`) suppose une chaîne (`string | undefined`). Un appelant JS non typé passant un objet/nombre provoquerait une `TypeError` au lieu d'une `FinopsException`. | Erreur non typée (500) sur payload malformé si non validé en amont. | **P3** | **PARTIAL** |

---

## 3. Preuves observées

- Lecture complète de `BackendAuthorizationService.ts` (`L1-318`).
- Exécution P0-1.3 de `P01AccountingSecurityFoundations.test.ts` (18/18 PASS) et `RbacStep1PermissionMatrices.test.ts` (18/18 PASS) + `RbacStep3MasterHeadTellerSecurity.test.ts` (35/35 PASS).
