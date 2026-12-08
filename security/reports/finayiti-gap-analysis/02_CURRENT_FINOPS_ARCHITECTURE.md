# 02 — ARCHITECTURE ACTUELLE FINOPS ERP (TRÉSORERIE & COMPTABILITÉ)

## 1. Stack Technologique Réelle
- **Frontend :** React `19.0.1`, TypeScript `~5.8.2`, Vite `6.2.3`, Tailwind CSS `4.1.14`, React Router `7.15.1`.
- **Backend API :** Express `4.21.2` (`server.ts`, bundlé vers `dist/server.cjs` et `api/_server.cjs` pour Vercel).
- **Base de données & Auth :** Firebase Auth + Cloud Firestore (base nommée `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`), Firebase Admin SDK `13.10.0`.
- **Cloud Functions :** `functions/src/index.ts` (2nd Gen `finopsEventOrchestrator` en `us-central1`).

## 2. Cartographie des Modules Caisse, Coffre, Transferts & GL

| Couche | Fichiers principaux | Rôle |
|---|---|---|
| **Types domaine** | `src/types/cashManagement.ts`, `src/types/accounting.ts`, `src/types/cash-basis.ts`, `src/types.ts` | Modèles `CashTill`, `BranchSafe`, `TillSession`, `TellerTransaction`, `InternalTransfer`, `CustomerTransfer`, `LedgerTransaction` |
| **Moteurs serveur (Admin SDK)** | `src/domains/cash/services/ServerInternalTransferEngine.ts`, `ServerTransferIntakeEngine.ts`, `ServerTransferPayoutEngine.ts`, `TillSessionAdminService.ts` | Transactions atomiques Firestore, idempotence (`idempotency_keys`), signatures HMAC (`v2_server`), écritures GL |
| **Moteurs domaine / client** | `src/domains/cash/services/TillSessionDomain.ts`, `TillSessionEngine.ts`, `CashTransferEngine.ts`, `TellerTransactionEngine.ts`, `EmployeeCashEligibilityService.ts` | Logique métier caisses/sessions/transferts, dénominations HTG/USD |
| **Mapping comptable** | `src/domains/cash/validation/cashAccountMapping.ts` | Mapping comptes `1010`, `1020`, `1015`, `1025`, `1110`, `1120`, `1910`, `1920`, `2400`, `2910`, `4010`, `4020`, `4100`, `4120`, `6120` |
| **Routes Express** | `server.ts`, `src/routes/transferRoutes.ts`, `src/modules/workflow/approval/serverApprovalRoutes.ts` | Endpoints `/api/cash/tills/auto-provision`, `/api/cash/sessions/close`, `/api/cash/sessions/reopen`, `/api/cash/transfers/*`, `/api/approvals/*` |
| **Repositories** | `src/repositories/CashManagementRepository.ts`, `CurrencyRateRepository.ts`, `LedgerRepository.ts`, `ForensicLogRepository.ts`, `CustomerTransferRepository.ts` | Accès Firestore client/admin et cache résilient |
| **RBAC & Profils** | `src/domains/rbac/operationalProfilePolicy.ts`, `serverEmployeeProfileVerifier.ts`, `src/services/PermissionService.ts`, `src/permissions/AccessResolver.ts` | Séparation tellers / exécutifs, interdiction P2 approbation transferts aux tellers |
| **Règles Firestore** | `firestore.rules` | `cash_tills` (`L1259`), `branch_safes` (`L1281`), `till_sessions` (`L1292`), `internal_transfers` (`L1303`), `teller_transactions` (`L1309`), `customer_transfers` (`L1315`), `ledger_transactions` (`L1452`), `forensic_logs` (`L643`) |
| **UI Trésorerie** | `src/components/cash/CashConsole.tsx`, `ApprovalQueueWidget.tsx`, `FundSafeModal.tsx`, `InternalTransferDialog.tsx`, `TellerTransactionModal.tsx`, `TillSessionModal.tsx`, `TodayRatesEditor.tsx`, `TransferPayoutDialog.tsx` | Interface opérationnelle guichet/coffre/taux |
