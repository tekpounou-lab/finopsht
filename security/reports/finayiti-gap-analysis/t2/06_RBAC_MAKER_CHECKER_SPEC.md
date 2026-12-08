# 06 — SPÉCIFICATION RBAC & MAKER-CHECKER (Workstream F)

## 1. Restrictions FINOPS Impérativement Préservées (`CONFIRMED`)
- **`MASTER_HEAD_TELLER` et `HEAD_TELLER` :** interdits d'approuver ou rejeter les transferts internes (`operationalProfilePolicy.ts:20-25`, `CashTransferEngine.ts:379-381`).
- **`JUNIOR_TELLER` / `SENIOR_TELLER` :** opérations guichet et demandes STT/TTS uniquement (`operational_profile: "teller"`), zéro approbation.
- **`AUDITOR` :** lecture seule stricte sur toutes les routes et collections.
- **Maker-Checker strict :** `initiator_id !== approver_id` vérifié côté serveur dans toutes les transactions d'approbation, clôture hors-seuil, réouverture, paie et créances.

## 2. Matrice d'Autorisation des Endpoints Proposés

| Endpoint | `OWNER` / `ADMIN` | `MANAGER` | `ACCOUNTANT` | `PAYROLL_MANAGER` | `MASTER_HEAD_TELLER` / `HEAD_TELLER` | `JUNIOR/SENIOR_TELLER` | `SUPERVISOR` | `AUDITOR` |
|---|---|---|---|---|---|---|---|---|
| `POST /api/ledger/entries` | ALLOW | ALLOW (branche) | ALLOW | DENY | DENY | DENY | DENY | DENY |
| `POST /api/ledger/entries/:txId/reverse` | ALLOW | DENY (ou Maker-Checker) | ALLOW (Maker-Checker) | DENY | DENY | DENY | DENY | DENY |
| `POST /api/ledger/bulk-import` | ALLOW | DENY | ALLOW (approbation Owner) | DENY | DENY | DENY | DENY | DENY |
| `POST /api/payroll/cycles/:id/seal` | ALLOW | DENY | DENY | ALLOW (Maker-Checker) | DENY | DENY | DENY | DENY |
| `POST /api/cash/transactions` | DENY (sauf override) | DENY | DENY | DENY | ALLOW (guichet propre) | ALLOW (guichet propre) | DENY | DENY |
| `POST /api/cash/transfers/internal/:id/approve` | ALLOW | ALLOW (branche) | DENY | DENY | **DENY (P2)** | **DENY (P2)** | DENY | DENY |
