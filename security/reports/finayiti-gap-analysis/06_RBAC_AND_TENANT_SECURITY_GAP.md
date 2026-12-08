# 06 — GAP ANALYSIS : RBAC, MAKER-CHECKER & ISOLATION TENANT (Module 6)

## 1. Conflit Majeur FINAYITI vs Politique P2 FINOPS

| Rôle | Spécification FINAYITI | Implémentation FINOPS réelle | Statut |
|---|---|---|---|
| **JUNIOR_TELLER / SENIOR_TELLER** | Demandes STT/TTS, clôture, aucune approbation | Idem (`AUTHORIZED_TRANSFER_INITIATOR_ROLES`, bloqués sur `approve`/`reject`) | `IMPLEMENTED_VERIFIED` |
| **HEAD_TELLER** | Approuve STT/TTS et ouvertures/clôtures de sa succursale | Peut superviser l'ouverture/clôture (`TILL_SUPERVISOR_ROLES`), mais **STRICTEMENT INTERDIT** d'approuver/rejeter tout transfert interne (`operationalProfilePolicy.ts:20-25`) | `CONFLICT_WITH_EXISTING_RBAC` |
| **MASTER_HEAD_TELLER** | Approbateur transversal (`isCompanyWideApprover`), approuve STS et `main_safe` | **STRICTEMENT INTERDIT** d'approuver/rejeter tout transfert interne (`CashTransferEngine.ts:379-381`, `607`) | `CONFLICT_WITH_EXISTING_RBAC` |
| **MANAGER / OWNER / ADMIN** | Approbations transferts, réouvertures et clôtures hors-seuil | `SUPERVISOR_TRANSFER_ROLES = MANAGER, OWNER, ADMIN, SUPER_ADMIN` (`ServerInternalTransferEngine.ts:79-84`) | `IMPLEMENTED_VERIFIED` |
| **ACCOUNTANT / AUDITOR** | View-only comptable, aucune manipulation physique de caisse | Exclus d'`AUTHORIZED_TRANSFER_INITIATOR_ROLES` et `TELLER_ROLES` | `IMPLEMENTED_VERIFIED` |
| **SUPERVISOR** | Présence / planning / performance branche/département | Aucun droit caisse, transfert, paie ou ledger (`PermissionService.ts:868-882`) | `IMPLEMENTED_VERIFIED` |

> **Règle impérative respectée :** La restriction FINOPS P2 interdisant à `MASTER_HEAD_TELLER` (et à tout teller) d'approuver ou rejeter les transferts internes doit être **strictement maintenue**.

## 2. Cohérence des 4 Couches d'Autorisation
1. **Frontend :** `PermissionService`, `AccessResolver`, `SubscriptionAccessControl`, `RouteGuards`.
2. **Backend Middleware :** `authenticateToken` (`serverAuthMiddleware.ts`) vérifiant ID Token Firebase + révocation + statut compte + `business_id`.
3. **Services Métier :** `ServerInternalTransferEngine`, `TillSessionDomain`, `serverEmployeeProfileVerifier`.
4. **Firestore Security Rules :**
   - `internal_transfers`, `teller_transactions`, `customer_transfers`, `forensic_logs` : écritures client bloquées (`if false`), Admin SDK uniquement.
   - **Écart P0 à corriger :** `ledger_transactions` (`firestore.rules:1455`) et `cash_tills`/`branch_safes` (`L1259-1290`) autorisent encore certaines écritures client directes.
