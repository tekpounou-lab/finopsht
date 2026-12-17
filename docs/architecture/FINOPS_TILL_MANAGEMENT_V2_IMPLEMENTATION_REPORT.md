# FINOPS ERP — TILL MANAGEMENT V2 IMPLEMENTATION & VALIDATION REPORT

**Date:** 2026-12-11  
**Scope:** Till Management, Branch/Main Safes, Teller Operations, Internal Transfers, GL Balances, Session Closures/Reopenings, Authoritative Statements, Pagination (>1,000 rows), Exports, RBAC, Multi-Tenancy, and Concurrency  
**Execution Environment:** Local workspace only (zero Production operational data modified; zero commits, pushes, or Production deployments executed)

---

## 1. Gate Initial — Actual Verified Stack & Architecture Mapping

Before any modification, the workspace stack was inspected and verified:

- **Git Status:** Workspace is not a Git repository (`fatal: not a git repository`).
- **Actual Backend & Database Stack:** Node.js + Express (`server.ts`) + **Firebase Admin SDK + Google Cloud Firestore** (project `finopsht`, database `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`) + React 19 / TypeScript / Vite / Tailwind CSS.
- **No Supabase / PostgreSQL / SQL Migrations Present:** Per Gate Initial rules, no migration to Supabase was introduced and no artificial SQL migrations were invented. Every Till Management V2 requirement was implemented natively on the verified **Firebase/Firestore + Express + React/TypeScript** architecture.

| V2 Reference Concept (Supabase/RPC Terminology) | Native FINOPS Implementation (Firebase/Firestore + Express) |
|---|---|
| RLS Policies (zero client writes on cash tables) | `firestore.rules` denying `create/update/delete` on all 8 cash collections (`cash_tills`, `branch_safes`, `till_sessions`, `teller_transactions`, `internal_transfers`, `cash_movements`, `cash_closures`, `till_assignment_locks`) |
| Unique DB Constraint on Active Teller+Currency | Transactional atomic lock document `till_assignment_locks/{businessId}_{canonicalTellerKey}_{currency}` enforced inside Firestore `runTransaction` |
| Secure Server RPC `get_till_balance` | `GET /api/cash/tills/:tillId/balance` -> `CashContainerAdminService.getTillBalance` behind `authenticateToken` + `authorizeTillRead` |
| Secure Server RPC `get_till_statement` | `GET /api/cash/tills/:tillId/statement` -> `CashContainerAdminService.getTillStatement` + pure `TillStatementService.buildTillStatement` |
| Server-Side Transactional Lifecycle & Transfers | `CashContainerAdminService`, `TillSessionAdminService`, `TillSessionDomain`, `ServerInternalTransferEngine` (Admin SDK `runTransaction`) |

---

## 2. Executive Status Matrix (12 Domains)

| # | Domain | Status | Evidence & Notes |
|---|---|---|---|
| 1 | **Security, Auth, RBAC & Tenant/Branch Isolation** | **PASS** | `authorizeTillRead` enforces active status (`ACCOUNT_INACTIVE`), role whitelist (excluding `EMPLOYEE`/missing role), tenant isolation (`FORBIDDEN_TENANT_ACCESS`), branch isolation (`FORBIDDEN_BRANCH_ACCESS` for `MANAGER`/`HEAD_TELLER`), and individual teller ownership (`TILL_ASSIGNED_TO_ANOTHER_TELLER`). `MASTER_HEAD_TELLER` blocked from transfer approvals. |
| 2 | **Firestore Rules & Zero Client Bypass** | **PASS** | Legacy client writes on `cash_movements` and `cash_closures` locked to `false`; new `till_assignment_locks` locked to `allow read, write: if false;`. Verified across all 8 cash collections in automated rules test. |
| 3 | **Till Assignments & Safe Hierarchy (`MAIN_SAFE` / `BRANCH_SAFE`)** | **PASS** | `OWNER` supervises/assigns tills and creates `MAIN_SAFE`/`BRANCH_SAFE`, while strictly blocked from opening individual tills (`FORBIDDEN_ROLE`). Unassigned tills cannot open (`TILL_UNASSIGNED`). Inactive employees rejected. Confirmed assignment emits atomic notification (`priority: "MEDIUM"`); failed assignment emits 0 notifications. |
| 4 | **Atomic Assignment Uniqueness Lock (Concurrency)** | **PASS** | Deterministic `till_assignment_locks/{biz}_{teller}_{currency}` read/written inside `runTransaction` in `upsertTill` and `assignTillTeller`, with automatic lock cleanup on reassignment. Verified under real `Promise.all` concurrent dual-assignment (strictly 1 winner, 1 `DUPLICATE_CURRENCY_ASSIGNMENT`). |
| 5 | **Till Opening, Closure & Reopening Lifecycle** | **PASS** | Atomic server-owned opening, closure, and formal Maker-Checker reopening. Deterministic `remitToSafeId` validates tenant, branch, currency, and `ACTIVE` safe status. Historical closed session figures remain immutable upon reopen (`REOPENED` flag blocks duplicate reopen). |
| 6 | **Variance Accounting (`1910`/`2910`) & Currency Thresholds** | **PASS** | Unified variance mapping: `OVERAGE -> 1910` (Surplus), `SHORTAGE -> 2910` (Shortage). Tenant `chart_of_accounts` verified inside closure transaction — missing `1910`/`2910` atomically aborts closure (`MISSING_VARIANCE_ACCOUNT`). Currency-specific tolerances enforced (`HTG: 500 HTG`, `USD: 5 USD` — never HTG threshold on USD). |
| 7 | **Internal Transfers (`STT`, `TTS`, `STS`) & Double-Reservation Lock** | **PASS** | Policy B preserved (`balance_cents` untouched while `PENDING_APPROVAL`), now paired with transactional `available_balance = balance_cents - sum(PENDING_APPROVAL outgoing)` enforcement in `requestTransfer` (`INSUFFICIENT_AVAILABLE_BALANCE`). Concurrent double-approval under `Promise.all` yields strictly 1 `EXECUTED` and 1 GL entry. |
| 8 | **GL Accounting & Authoritative Balances (`ledger_balance` / `pending_reserved` / `available_balance`)** | **PASS** | Cumulative `POSTED` GL calculation ignores `DRAFT`/`REVERSED`, isolates HTG vs USD, supports both camelCase & snake_case transfer metadata, and fails visibly (`TILL_BALANCE_CALCULATION_FAILED` / HTTP 503) instead of silently returning `0`. |
| 9 | **Authoritative Statements, Source Filters & Period Comparison** | **PASS** | `TillStatementService.buildTillStatement` calculates full-GL cumulative opening/closing balances strictly BEFORE display `sourceFilter` (`ALL` / `TELLER_TRANSACTION` / `INTERNAL_TRANSFER` / `VARIANCE`), deduplicates linked GL rows while capturing `1910`/`2910` variances, and computes equal-length preceding period deltas. |
| 10 | **Pagination (>1,000 Rows) & `America/Port-au-Prince` Timezone** | **PASS** | Deterministic page & cursor pagination tested over 1,250 movements (25 pages & 13 cursors) with 0 duplicates and 0 omissions in ~477ms (after caching `Intl.DateTimeFormat` in `dateUtils.ts`). Midnight Haiti boundary (`03:55Z` = prior day 23:55 HT vs `04:05Z` = next day 00:05 HT) verified. |
| 11 | **Exports (CSV & Printable PDF/HTML) & Frontend UI Hardening** | **PASS** | `TillSessionModal` fetches authoritative GL balance on close, blocks closure on load error (no silent `0`), keeps physical count strictly un-prefilled, and displays currency-specific tolerance warnings. `TellerTransactionModal` adds filters, pagination, Haiti timestamps, visible error banner, formula-safe CSV export, and printable HTML/PDF export. `CashConsole` surfaces explicit `loadError` and respects `safe_level`. |
| 12 | **End-to-End Production Deployment Verification** | **NOT_VERIFIED** | Local build, TypeScript lint, live Express server endpoints (`/api/health`, `/api/cash/tills/:id/balance`, `/api/cash/tills/:id/statement`), and automated unit/concurrency tests are all **PASS** locally. Production deployment & live Firestore rules deployment remain intentionally **NOT_VERIFIED** (unexecuted pending explicit user approval). |

---

## 3. Root Causes Identified & Fixed

1. **Legacy Firestore Client Write Bypass (`cash_movements`, `cash_closures`):** Both collections still allowed client-side mutations in `firestore.rules`. Locked to `allow create, update, delete: if false;` and added server-only `till_assignment_locks`.
2. **Simultaneous Dual-Assignment Race Condition:** Previously relied solely on non-locked query scans across `cash_tills`. Added deterministic `till_assignment_locks/{businessId}_{canonicalTellerKey}_{currency}` read/write inside Firestore transactions + atomic `priority: "MEDIUM"` assignment notifications.
3. **Variance Accounting Mismatch (`OVERAGE` mapped to `2910`):** Unified `CashAccountMapping.resolveVarianceAccount` and `TillSessionDomain.evaluateTillClosure` to post `OVERAGE -> 1910` and `SHORTAGE -> 2910`, with fail-closed tenant COA validation inside the closure transaction (`MISSING_VARIANCE_ACCOUNT`).
4. **Missing Currency-Specific Variance Thresholds:** Added `CURRENCY_VARIANCE_TOLERANCE_CENTS` (`HTG: 50_000` cents = 500 HTG, `USD: 500` cents = 5 USD) and `evaluateVarianceTolerance` enforced both in backend domain evaluation and `TillSessionModal`.
5. **Policy B Double-Reservation Gap on Pending Transfers:** Added transactional pending-outgoing sum validation inside `ServerInternalTransferEngine.requestTransfer` so concurrent or sequential pending requests cannot over-reserve a till or safe (`INSUFFICIENT_AVAILABLE_BALANCE`), and switched approval GL dates from UTC slice to `America/Port-au-Prince` (`getHaitiDateString`).
6. **Silent `0` Fallback & Unpaginated Client-Side Statement Reconstruction:** Replaced client-side statement aggregation with server-authoritative `GET /api/cash/tills/:tillId/balance` and `GET /api/cash/tills/:tillId/statement`. Errors propagate explicitly (HTTP 401/403/404/503) and disable closure submission in `TillSessionModal`.
7. **Service-Layer Inactive Actor Defense-in-Depth:** Added explicit `actor.status !== "ACTIVE"` rejection (`ACCOUNT_INACTIVE`) inside `CashContainerAdminService.authorizeTillRead`.
8. **High-Volume Timezone Performance Bottleneck (>1,000 Rows):** Cached `Intl.DateTimeFormat` at module level in `src/utils/dateUtils.ts`, reducing 1,250-row full pagination traversal from >5,000ms to ~477ms.
9. **GL Attribution & Variance Detection Compatibility:** Extended `TillBalanceCalculator` to recognize snake_case transfer metadata (`destination_till_id` / `source_till_id`) and `TillStatementService` to preserve custom `TellerTransaction` descriptions and detect `1910`/`2910` / snake_case `variance_type` variance entries.
10. **Preview Container Build Memory Spike:** Set `build.reportCompressedSize: false` in `vite.config.ts` so `npm run build` completes reliably inside 4 GB preview containers without OOM restarts.

---

## 4. Files Modified & Created

### Created Files
- `src/domains/cash/services/TillStatementService.ts` — Authoritative statement builder, pagination (>1,000 rows), source filter isolation, period comparison, `America/Port-au-Prince` date helpers, formula-safe CSV exporter, and printable PDF/HTML export document builder.
- `src/tests/unit/cash/TillManagementV2Comprehensive.test.ts` — 19 comprehensive unit & real `Promise.all` concurrency tests across all 7 required Section 15 categories.
- `FINOPS_TILL_MANAGEMENT_V2_IMPLEMENTATION_REPORT.md` — This report.

### Modified Files
- `firestore.rules` — Locked legacy `cash_movements` & `cash_closures` client writes; added server-only `till_assignment_locks`.
- `server.ts` — Mounted `GET /api/cash/tills/:tillId/balance` and `GET /api/cash/tills/:tillId/statement` behind `authenticateToken`; mapped V2 domain errors to explicit HTTP statuses (403/409/503).
- `vite.config.ts` — Added `build.reportCompressedSize: false` to prevent OOM during production builds in memory-constrained preview containers.
- `src/types/cashManagement.ts` — Added `safe_level`, variance tolerance/remittance fields on `TillSession`, and structured V2 `TillStatement` / pagination / period comparison types.
- `src/domains/cash/validation/cashAccountMapping.ts` — Added `CASH_VARIANCE_OVERAGE` (`1910`), `CASH_VARIANCE_SHORTAGE` (`2910`), and `resolveVarianceAccount`.
- `src/domains/cash/services/CashContainerAdminService.ts` — Added transactional `till_assignment_locks`, atomic confirmed `MEDIUM` notifications, `safe_level` support, Haiti business date on session open, `authorizeTillRead` (with active-status guard), `getTillBalance`, and `getTillStatement`.
- `src/domains/cash/services/TillSessionDomain.ts` — Added `CURRENCY_VARIANCE_TOLERANCE_CENTS`, `evaluateVarianceTolerance`, `1910`/`2910` + COA enforcement, deterministic `remitToSafeId` validation, and Haiti GL date fallback.
- `src/domains/cash/services/TillSessionAdminService.ts` — Loaded tenant `chart_of_accounts` and optional `remitToSafeId` inside the closure transaction.
- `src/domains/cash/services/TillSessionEngine.ts` — Added `getTillBalance` and upgraded `getTillStatement` to call authoritative server endpoints; removed unused client Firestore imports.
- `src/domains/cash/services/ServerInternalTransferEngine.ts` — Added transactional `INSUFFICIENT_AVAILABLE_BALANCE` double-reservation guard under Policy B and Haiti GL date on transfer approval.
- `src/domains/cash/services/TillBalanceCalculator.ts` — Added snake_case transfer metadata support (`destination_till_id` / `source_till_id`).
- `src/utils/dateUtils.ts` — Cached `Intl.DateTimeFormat` instance for `America/Port-au-Prince` performance.
- `src/components/cash/TillSessionModal.tsx` — Fetches authoritative GL balance on close, blocks closure on error, enforces un-prefilled physical count, displays currency-specific tolerance warnings and `1910`/`2910` labels.
- `src/components/cash/TellerTransactionModal.tsx` — Added server-paginated statement view, source filter chips, full-GL balance summary, period comparison delta, Haiti timestamps, visible error banner, CSV export, and printable PDF/HTML export.
- `src/components/cash/CashConsole.tsx` — Added explicit `loadError` banner with retry action and `safe_level` (`MAIN_SAFE` vs `BRANCH_SAFE`) card support.
- `src/tests/unit/security/PhaseD3TillClosureSecurityAndIntegrity.test.ts` — Updated line 1001 `OVERAGE` credit account expectation from legacy `"2910"` to canonical V2 `"1910"`.

---

## 5. Rules & Indexes Check

- **`firestore.rules`:** Audited and hardened locally (not deployed to Production). All 8 cash-related collections strictly deny direct client writes.
- **`firestore.indexes.json`:** Existing composite indexes for `business_id` queries remain compatible with all server queries (`ledger_transactions`, `teller_transactions`, `internal_transfers`, `till_sessions`, `cash_tills`, `chart_of_accounts` all filter by `business_id` and perform deterministic in-memory sorting/pagination server-side without requiring risky new Production composite index migrations before deployment).

---

## 6. Validation Performed (Exact Results — Re-verified in Final Release Readiness Gate)

### 6.1 Targeted Cash & Security V2 Vitest Suites — **PASS**
Command:
```bash
npx vitest run --silent=true --maxWorkers=2 \
  src/tests/unit/cash/TillManagementV2Comprehensive.test.ts \
  src/tests/unit/cash/ServerInternalTransferEngine.test.ts \
  src/tests/unit/security/P0SecurityRemediation.test.ts \
  src/tests/unit/security/P023BackendCashAndSafeWrites.test.ts
```
Actual Output: **4 / 4 test files PASSED — 44 / 44 tests PASSED (0 failed, 0 skipped) in 3.89s.**

### 6.2 Extended Active Domain Suites (Till, Cash, Transfers, RBAC, Attendance, QR Badges) — **PASS**
Command:
```bash
npx vitest run --silent=true --maxWorkers=2 \
  src/tests/unit/cash/TillManagementV2Comprehensive.test.ts \
  src/tests/unit/cash/ServerInternalTransferEngine.test.ts \
  src/tests/unit/cash/ServerInternalTransferApiRoutes.test.ts \
  src/tests/unit/cash/TillsLifecycleAndIntegrity.test.ts \
  src/tests/unit/cash/OperationalProfileWorkflow.test.ts \
  src/tests/unit/cash/CashSettlementAndMultiCurrency.test.ts \
  src/tests/unit/cash/CashSettlementsPanel.test.ts \
  src/tests/unit/security/P0SecurityRemediation.test.ts \
  src/tests/unit/security/P023BackendCashAndSafeWrites.test.ts \
  src/tests/unit/security/P024InternalTransferSecurity.test.ts \
  src/tests/unit/security/PhaseD2TillProvisioningSecurity.test.ts \
  src/tests/unit/security/AttendanceP0RbacRemediation.test.ts \
  src/tests/unit/security/AttendanceP02SecurityRemediation.test.ts \
  src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts \
  src/tests/unit/staff/BadgeLifecycleAndScanner.test.ts
```
Actual Output: **15 / 15 test files PASSED — 168 / 168 tests PASSED (0 failed, 0 skipped) in 15.21s.**  
*Audit reconciliation note on the prior 14-suite / 172-test figure in `FINOPS_TILL_MANAGEMENT_TELLER_AUDIT_REPORT.md`:* `src/tests/unit/cash/TillManagementCompleteAuditRemediation.test.ts` (from the earlier audit pass) was deleted in another session prior to V2 and superseded by `src/tests/unit/cash/TillManagementV2Comprehensive.test.ts` (19 tests). The live, verified passing count across all 15 active domain suites is **168 / 168**.

### 6.3 Full Repository Vitest Run — **PARTIAL (0 V2 Regressions)**
Command: `npx vitest run --silent=true --maxWorkers=2 --reporter=json --outputFile=/tmp/vitest-results.json`  
Actual Output: **1,781 PASSED, 130 SKIPPED, 71 FAILED** (across 1,982 total tests; 760/833 describe suites passed; 8 emulator-only integration files exited at suite level because no local Firestore Emulator is running).  
Exact forensic breakdown of all **71 failures** (0 caused by V2 files):
- **30 failures — Legacy Client-SDK Cash/Transfer unit tests calling relative `/api/*` URLs in Node without `global.fetch` mock:**
  - `src/tests/unit/cash/TellerAndTillManagementScenarios.test.ts` (10) — `Failed to parse URL from /api/cash/tills`
  - `src/tests/unit/security/PhaseD3TillClosureSecurityAndIntegrity.test.ts` (7 client-side tests) — `Failed to parse URL from /api/cash/sessions/close` *(all server-side tests including canonical `OVERAGE -> 1910` PASSED)*
  - `src/tests/unit/security/P2RbacCashSecurityRemediation.test.ts` (4) — `Erreur réseau (/api/transfers/internal/...)`
  - `src/tests/unit/cash/TransferPayoutEngineConcurrency.test.ts` (4) — `Erreur réseau (/api/transfers/payout)`
  - `src/tests/unit/cash/TransferIntakeAndPayoutLifecycle.test.ts` (3) — `Failed to parse URL from /api/transfers/intake`
  - `src/tests/unit/cash/TransferPayoutEngine.test.ts` (2) — `Failed to parse URL from /api/transfers/payout`
- **23 failures — Unrelated Payroll suites:** `PayrollExportIntegrityP0A.test.ts` (16), `CompletePayrollReversalIntegrityENG05.test.ts` (3), `PostENG05FrontendBackendIntegration.test.ts` (2), `PostENG05RecoveryIntegrity.test.ts` (1), `PayrollAdversarialValidation.test.ts` (1).
- **15 failures — Unrelated Firestore Emulator / Schema / Naming / ExchangeRate / Ledger suites:** `NamingAndIntegrityPhase2.test.ts` (5), `schema-corrections-phase3.test.ts` (4), `AutomatedIntegrityAndEventBusPhase3.test.ts` (3), `Phase131RuntimeVerification.integration.test.ts` (1), `CentralExchangeRatesModule.test.ts` (1), `P022RemainingLedgerProducers.test.ts` (1).
- **3 failures — Unrelated `tests/unit/FirestoreRulesModGov8.test.ts`:** `B1` (`users` self-creation), `B2` (expects legacy client `allow create` on `forensic_logs`), `B6` (SuperAdmin `email_verified`).

### 6.4 TypeScript Lint & Production Build — **PASS**
- `npm run lint` (`tsc --noEmit` via `lint_applet`): **PASS** — `Linting completed successfully` (0 errors).
- `npm run build` (`vite build && esbuild server.ts -> dist/server.cjs & api/_server.cjs` via `compile_applet`): **PASS** — `Build succeeded - the applet is compiled`.

### 6.5 Local Dev Server Runtime Verification (`http://127.0.0.1:3000`, Read-Only) — **PASS**
- `GET /api/health` -> **HTTP 200** (`application/json; charset=utf-8`): `{"status":"ok","timestamp":"2026-12-11T16:53:10.765Z","offlineReady":true,"service":"FinOps Enterprise ERP Engine"}`
- `GET /api/cash/tills/test_till/balance` (no `Authorization` header) -> **HTTP 401** (`application/json; charset=utf-8`): `{"error":"UNAUTHORIZED","message":"Missing or malformed Authorization Bearer header."}`
- `GET /api/cash/tills/test_till/statement` (no `Authorization` header) -> **HTTP 401** (`application/json; charset=utf-8`): `{"error":"UNAUTHORIZED","message":"Missing or malformed Authorization Bearer header."}`

---

## 7. Remaining Anomalies, Risks & Production Deployment Separation

- **Local Verified (`PASS`) vs Production (`NOT_VERIFIED`):** All code, rules, build artifacts, endpoints, and tests above are verified **locally only**. Production (`finopsht`) has **not** been modified, Firestore rules have **not** been deployed, Vercel has **not** been deployed, and no commit or push was executed.
- **Workspace Git Context:** Active workspace path is `/app/applet` and is **not a Git repository** (`fatal: not a git repository`). Files must be synced into the target Git repo before committing.
- **Pre-existing Legacy Unit Tests:** 6 legacy Cash/Transfer client-SDK unit test files (30 tests) and 12 unrelated legacy/emulator test files (41 tests) remain failing in Node without a mock fetch / Firestore emulator harness; zero regressions were introduced by V2.
- **Non-Blocking Minor Follow-ups (Not Release Blockers):**
  1. Unused `setDoc`/`deleteDoc` imports remain in `src/repositories/CashManagementRepository.ts` (lines 7, 10) and `setDoc` in `src/domains/cash/services/TellerTransactionEngine.ts` (line 2) — never invoked at runtime.
  2. Session reopening has a verified server endpoint (`POST /api/cash/sessions/reopen`) and client wrapper (`TillSessionEngine.reopenSessionViaApi`) with Maker-Checker enforcement, while `CashConsole.tsx`/`TillSessionModal.tsx` do not yet render a dedicated reopen trigger button.
- **Production Pre-Deployment Prerequisites (Awaiting Explicit User Approval):**
  1. Deploy updated `firestore.rules` (locking `cash_movements`, `cash_closures`, and `till_assignment_locks`).
  2. Deploy the rebuilt frontend & backend (`npm run build`) to Vercel/Production.
  3. Confirm active accounts `1910` (Excédents de Caisse) and `2910` (Manquants de Caisse) exist in Production tenants' `chart_of_accounts` before closing sessions with variances.

---

## 8. Final Release Readiness Gate Verification

### 8.1 Firestore Rules & UI-to-Server Write Path Audit (8 Collections)

| Collection | `firestore.rules` Write Rule | Server Write Endpoint / Service | UI Call Path Verified | Status |
|---|---|---|---|---|
| `cash_tills` | `allow create, update, delete: if false;` (L1262) | `POST /api/cash/tills`, `/api/cash/tills/:tillId/assign`, `/api/cash/tills/auto-provision`, `/api/cash/sessions/*`, `/api/cash/teller-transactions` | `CashConsole.tsx` -> `CashManagementRepository.saveTill` / `assignTillTeller` / `autoProvisionTillsForBusiness`; `TillSessionModal.tsx` -> `TillSessionEngine` | **PASS** |
| `branch_safes` | `allow create, update, delete: if false;` (L1274) | `POST /api/cash/safes`, `/api/cash/tills/auto-provision`, `/api/cash/transfers/internal/*` | `CashConsole.tsx` -> `CashManagementRepository.saveSafe` / `autoProvisionTillsForBusiness`; `FundSafeModal.tsx` / `InternalTransferDialog.tsx` / `ApprovalQueueWidget.tsx` | **PASS** |
| `till_sessions` | `allow create, update, delete: if false;` (L1280) | `POST /api/cash/sessions/open`, `/api/cash/sessions/close`, `/api/cash/sessions/reopen` | `TillSessionModal.tsx` -> `TillSessionEngine.openSession` / `closeSessionViaApi` (`saveSession` client write explicitly disabled; `reopenSessionViaApi` ready on server) | **PASS** |
| `teller_transactions` | `allow create, update, delete: if false;` (L1292) | `POST /api/cash/teller-transactions`, `/api/cash/transfers/payout`, `/api/cash/transfers/intake` | `TellerTransactionModal.tsx` -> `TellerTransactionEngine.postTellerTransaction` -> `/api/cash/teller-transactions`; `TransferPayoutDialog.tsx` -> `/api/cash/transfers/payout` | **PASS** |
| `internal_transfers` | `allow create, update, delete: if false;` (L1285–1286) | `POST /api/cash/transfers/internal/request`, `/:id/approve`, `/:id/reject`, `/fund-safe` (also mounted on `/api/transfers/internal/*`) | `InternalTransferDialog.tsx`, `FundSafeModal.tsx`, `ApprovalQueueWidget.tsx`, `CashTransferEngine.ts` (`saveTransfer` client write explicitly disabled) | **PASS** |
| `cash_movements` | `allow create, update, delete: if false;` (L1329) | None needed (legacy collection unused by UI/services) | 0 references in `src/` (non-test) — zero client write risk | **PASS** |
| `cash_closures` | `allow create, update, delete: if false;` (L1335) | Unified on `till_sessions` via `POST /api/cash/sessions/close` | 0 references in `src/` (non-test) — zero client write risk | **PASS** |
| `till_assignment_locks` | `allow read, write: if false;` (L1339) | Exclusively `CashContainerAdminService.upsertTill` & `assignTillTeller` inside `runTransaction` | Server-only (0 client references) | **PASS** |

*Associated collections verified:* `ledger_transactions` (server-only via `/api/cash/*` & `/api/transfers/*`), `cash_settlements` (`CashSettlementRepository.save` -> `POST /api/cash/settlements`), `forensic_logs` (`ForensicLogRepository` -> `POST /api/audit/forensic-logs`), and assignment `notifications` (written atomically server-side inside `CashContainerAdminService` transactions with `priority: "MEDIUM"`). **No legitimate UI operation is blocked by the new Firestore rules.**

### 8.2 Accounting & Security Safeguards Audit

| Safeguard | Verified Implementation & Test Proof | Status |
|---|---|---|
| Business & branch isolation | `FORBIDDEN_TENANT_ACCESS`, `FORBIDDEN_BRANCH_ACCESS`, `ACCOUNT_INACTIVE` enforced in `CashContainerAdminService`, `TillSessionAdminService`, `ServerInternalTransferEngine` | **PASS** |
| Individual Teller assignment | `TILL_UNASSIGNED` & `TILL_ASSIGNED_TO_ANOTHER_TELLER` enforced on open, teller operations, transfer requests, and till reads | **PASS** |
| No auto-assignment | `openTillSession` strictly blocks `OWNER`/`MANAGER` and preserves `assigned_teller_id` unchanged (zero `\|\| auth.uid` fallback); `OWNER`/`MANAGER` rejected by `EmployeeCashEligibilityService` | **PASS** |
| Transactional Teller + currency uniqueness | Atomic `till_assignment_locks/{biz}_{canonicalTellerKey}_{currency}` read/written in `runTransaction`; `Promise.all` dual-assign test confirms 1 winner + 1 `DUPLICATE_CURRENCY_ASSIGNMENT` | **PASS** |
| Pending transfer reservations | Policy B `available_balance = balance_cents - sum(PENDING_APPROVAL outgoing)` enforced transactionally in `requestTransfer` & `postTellerCashOperation` (`INSUFFICIENT_AVAILABLE_BALANCE`) | **PASS** |
| Maker-Checker | `MAKER_CHECKER_VIOLATION` enforced on transfer approval/rejection & session reopening; `MASTER_HEAD_TELLER` & teller roles blocked from transfer approvals | **PASS** |
| No double validation | Transactional status guard in `ServerInternalTransferEngine.approveTransfer`; `Promise.all` double-approve test confirms strictly 1 `EXECUTED` + 1 GL entry | **PASS** |
| Variance accounts `1910` & `2910` | `OVERAGE -> 1910`, `SHORTAGE -> 2910`; tenant `chart_of_accounts` checked inside closure transaction (`MISSING_VARIANCE_ACCOUNT` aborts closure); currency tolerances (`HTG: 500`, `USD: 5`) | **PASS** |
| GL `POSTED` balance consistency | `TillBalanceCalculator` filters strictly `status === "POSTED"`, isolates HTG/USD, ignores `DRAFT`/`REVERSED` | **PASS** |
| No silent zero fallback | `getTillBalance` propagates `TILL_BALANCE_CALCULATION_FAILED` (HTTP 503); `TillSessionModal` displays error and disables closure submission | **PASS** |
| Formula-safe CSV export | `escapeCsvCell` in `TillStatementService.ts` prefixes `=`, `+`, `-`, `@`, `\t`, `\r` with `'` and safely quotes RFC-4180 cells | **PASS** |

### 8.3 Gate Summary Matrix

| Gate Check | Environment | Status |
|---|---|---|
| Workspace files & reports integrity | Local (`/app/applet`, non-Git) | **PASS** |
| `npm run lint` (`tsc --noEmit`) | Local | **PASS** |
| `npm run build` (Vite + esbuild CJS bundles) | Local | **PASS** |
| Targeted V2 Vitest suites (4 files / 44 tests) | Local | **PASS** |
| Active Till/Cash/RBAC/Attendance suites (15 files / 168 tests) | Local | **PASS** |
| Full repo Vitest run (1,781 pass / 130 skip / 71 pre-existing legacy fail; 0 V2 regressions) | Local | **PARTIAL** |
| Firestore Rules (8 collections) & UI-to-server write paths | Local | **PASS** |
| Accounting & Security safeguards (11/11) | Local | **PASS** |
| Local API endpoints (`/api/health` 200, `/balance` 401, `/statement` 401) | Local | **PASS** |
| Production Firestore rules / Vercel deployment / live Production data | Production (`finopsht`) | **NOT_VERIFIED** |

---

## FINAL RELEASE READINESS VERDICT

**`READY FOR COMMIT`**

All Till Management V2 code, Firestore rules, accounting/security safeguards, TypeScript lint, production build, local API authentication gates, and active automated test suites (44/44 targeted V2; 168/168 extended domain) are verified **PASS** locally with zero regressions and zero Firestore client-write blockers. Because `/app/applet` is not a Git repository, export/sync the verified workspace changes into your target Git repository before committing. Production deployment (`firestore.rules`, Vercel build, and Production tenant COA `1910`/`2910` verification) remains intentionally unexecuted and **NOT_VERIFIED** pending explicit authorization.

