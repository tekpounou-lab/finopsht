# 01 — AUDIT A : `BackendAuthorizationService.ts`

- **Fichier :** `src/domains/accounting/security/BackendAuthorizationService.ts` (`L1-L307`)
- **Verdict composant :** **`READY_WITH_LIMITATIONS`**

## 1. Contrôles Vérifiés (`PASS`)
- Rejet non authentifié (`L113-L115`), compte inactif (`L117-L125`), rôle inconnu (`L127-L135`), escalade via `claimedRole`/`claimedBusinessId` (`L137-L162`), isolation tenant (`L164-L173`), `AUDITOR` lecture seule (`L176-L181`), interdiction P2 `MASTER_HEAD_TELLER` & `HEAD_TELLER` sur `TRANSFER_APPROVE`/`TRANSFER_REJECT` (`L253-L262`), Maker-Checker (`L190-L202`).
- Réutilise `operationalProfilePolicy.ts` et `serverAuthMiddleware.ts` sans duplication ni divergence de matrice RBAC.

## 2. Constats & Limitations
| ID | Gravité | Lignes | Preuve & Impact | Statut |
|---|---|---|---|---|
| **A-P1** | **P1** | `L290-L303` (`assertBranchScope`) | `if (!targetBranchId \|\| !targetBranchId.trim()) return;` — si un futur endpoint P0-2 omet `targetBranchId` pour un rôle scopé branche (`MANAGER`, `HEAD_TELLER`, `JUNIOR_TELLER`), la vérification de branche est ignorée. | `PARTIAL` |
| **A-P2a** | **P2** | `L117` | `actorStatus` est optionnel (défaut `"ACTIVE"`) ; dépend du middleware `authenticateToken` en amont pour garantir que le statut Firestore `users/{uid}` est lu. | `PARTIAL` |
| **A-P2b** | **P2** | `L263-L269` | `operationalProfile` est optionnel pour `CASH_OPERATE` ; l'appelant P0-2 doit impérativement fournir la valeur vérifiée par `verifyServerEmployeeOperationalProfile`, jamais celle du body client. | `PARTIAL` |
