# 03 — CARTOGRAPHIE DES PRODUCTEURS & CONSOMMATEURS `ledger_transactions`

## 1. Règle Firestore Actuelle (`firestore.rules:1452-1458`)
- **`allow get, list` (`L1453-1454`) :** `isSuperAdmin() || isTenantScoped(getBusinessId(resource.data))`.
- **`allow create` (`L1455`) :** `isSuperAdmin() || isNonAuditorTenantMember(getBusinessId(request.resource.data))`.
  - `isNonAuditorTenantMember` (`L272-277`) autorise **tout membre authentifié du tenant sauf `AUDITOR`** (`EMPLOYEE`, `JUNIOR_TELLER`, `SUPERVISOR`, etc.).
  - **Aucune validation** de `amount_cents > 0`, d'équilibre `debit == credit`, de devise, de `status`, ni d'immutabilité.
- **`allow update` (`L1456`) :** `isTenantFinanceOrManager` + même tenant, sans bloquer la modification d'une écriture `POSTED` ou `LOCKED` (`isImmutable: true`).
- **`allow delete` (`L1457`) :** `isSuperAdmin()` uniquement.

## 2. Producteurs Identifiés

| ID | Fichier & Lignes | SDK | Flux / Fonction | Risque |
|---|---|---|---|---|
| **LP-01** | `src/repositories/LedgerRepository.ts:237,320,392,462` | Client SDK | `save`, `reverseTransaction`, `batchSave`, `bulkImportWithAudit` | Client SDK ; validation `validateLedgerForeignKeys` uniquement côté client |
| **LP-02** | `src/components/DashboardShell.tsx:431` | Client SDK | Écriture directe `doc(db, "ledger_transactions", finalTx.id)` depuis composant UI | Contournement couche repository/API depuis l'UI |
| **LP-03** | `src/repositories/EmployeeReceivableRepository.ts:145` | Client SDK | Avance/créance employé | Client SDK |
| **LP-04** | `src/repositories/PayrollRepository.ts:719,801` | Client SDK | Écritures paie côté client (coexiste avec Admin SDK en `L659`) | Double chemin Client/Admin |
| **LP-05** | `server.ts:1908,2009` | Admin SDK | Approbation & remboursement créances employés | Sécurisé côté serveur |
| **LP-06** | `src/repositories/PayrollRepository.ts:659` | Admin SDK | Exécution paie serveur (`params.firestoreAdmin`) | Sécurisé côté serveur |
| **LP-07** | `ServerInternalTransferEngine.ts` / `ServerTransferIntakeEngine.ts` / `ServerTransferPayoutEngine.ts` / `TillSessionAdminService.ts` | Admin SDK | Écritures GL trésorerie (`gl_xfer_*`, écarts `2910`, guichet) | Sécurisé côté serveur |

## 3. Consommateurs Identifiés (7 points de lecture)
1. `src/hooks/useAnalyticsSubscriptions.ts:118` (BI / Analytics temps réel, limite 300)
2. `src/hooks/useLedgerTransactions.ts:27`
3. `src/hooks/useRealtimeEnterpriseSync.ts:53-58` (sync temps réel, limite 3000)
4. `src/repositories/LedgerRepository.ts:109,183` (`listByBusiness`, `listByBusinessPaginated`)
5. `src/repositories/PerformanceRepository.ts:37`
6. `src/services/SnapshotRebuildService.ts:215` (reconstruction des snapshots financiers)
7. `src/pages/FinanceLedger.tsx:321` (interface Grand Livre)
