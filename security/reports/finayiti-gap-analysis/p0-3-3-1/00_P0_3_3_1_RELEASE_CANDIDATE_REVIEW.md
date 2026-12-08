# P0-3.3.1 — Revue Forensique et Préparation du Lot de Release P0 — FINOPS ERP

**Date :** 2026-12-08  
**Mode :** Audit strictement READ-ONLY (aucun `git add`, `git commit`, `git push`, ni modification de fichier)  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict :** **`READY_FOR_RELEASE_REVIEW`** *(Lot P0-1 à P0-2.12 entièrement identifié, propre et compilable ; en attente d'autorisation explicite de commit/push).*

---

## 1. HEAD et état Git initial

- **Branche :** `main`
- **HEAD de référence :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4` (`31c91b8 fix(rbac): allow supervisor role in invitations`)
- **Total des entrées `git status --short` :** **48** (`26` fichiers modifiés `M` + `22` entrées non suivies `??`, dont les dossiers `security/` et `src/domains/accounting/`).
- **Hygiène diff (`git diff --check`) :** **PASS** (`0` erreur d'espacement ou conflit).
- **Recherche de secrets (`git diff`) :** **PASS** (`0` clé privée, clé API ou credential détecté).

---

## 2. Inventaire exhaustif & Classification des entrées

### Catégorie A — `REQUIRED_RELEASE_P0` (Code applicatif, Backend & Firestore Rules P0-1 → P0-2.12)

| Chemin | État Git | Phase | Description & Justification | Risque d'omission |
|---|---|---|---|---|
| `firestore.rules` | `M` | P0-2.5 / P0-2.7 | Verrouillage backend-owned (`ledger_transactions`, `cash_tills`, `branch_safes`, `till_sessions`, `internal_transfers`, `teller_transactions`, `customer_transfers`, `cash_transfers`, `cash_registers`, `cash_settlements`, `idempotency_keys`, `ledger_reference_locks`, `forensic_logs`). SHA-256 : `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A` | Critique (laisse les écritures directes ouvertes) |
| `server.ts` | `M` | P0-2.1..2.12 | Endpoints authentifiés `/api/ledger/*`, `/api/cash/*`, `/api/payroll/cycles/:cycleId/{seal,reverse}` | Critique (casse le frontend migré) |
| `src/routes/transferRoutes.ts` | `M` | P0-2.4 / P0-2.7 | Routes `/api/cash/transfers/*` et `/api/audit/forensic-logs` | Critique |
| `src/domains/accounting/security/{AccountingValidator,BackendAuthorizationService,FinancialAuditService,FinancialTransactionContext,PersistentIdempotencyService}.ts` | `??` | P0-1..1.2 | Fondations de sécurité, validation double-partie, RBAC succursale, idempotence liée à l'acteur, audit HMAC V2 | Critique (`server.ts` ne compile pas sans) |
| `src/domains/accounting/services/LedgerAdminService.ts` | `??` | P0-2.1, 2.2, 2.9 | Services Admin SDK Grand Livre (`create`, `bulkImport`, `reverse`, `deleteDraft`, `repairAttribution`) | Critique |
| `src/domains/cash/services/CashContainerAdminService.ts` | `??` | P0-2.3, 2.7, 2.8 | Services Admin SDK caisses, coffres, sessions et `saveSettlement` | Critique |
| `src/domains/payroll/services/PayrollReversalAdminService.ts` | `??` | P0-2.11 | Contrepassation atomique de paie | Critique |
| `src/domains/payroll/services/PayrollSealingAdminService.ts` | `??` | P0-2.12 | Scellement atomique de paie | Critique |
| `src/domains/cash/services/{CashTransferEngine,ServerInternalTransferEngine,TellerTransactionEngine,TillSessionEngine,TransferIntakeEngine,TransferPayoutEngine}.ts` | `M` | P0-2.3..2.4 | Suppression écritures Client SDK caisse/coffre/transferts et routage backend | Critique |
| `src/repositories/{CashManagement,CashSettlement,EmployeeReceivable,ForensicLog,Ledger,Payroll}Repository.ts` | `M` | P0-2.1..2.12 | Délégation API backend + suppression des fallbacks Client SDK | Critique |
| `src/services/payroll/PayrollService.ts` | `M` | P0-2.11..2.12 | Migration `sealPayrollCycle` et `reversePayrollCycle` vers endpoints backend | Critique |
| `src/domains/organization/services/DepartmentIntegrityService.ts` | `M` | P0-2.9 | Routage `ledger_transactions` via `LedgerRepository.repairAttribution` | Critique |
| `src/components/DashboardShell.tsx` | `M` | P0-2.1 | Suppression écritures directes ledger depuis shell | Élevé |
| `src/components/cash/TransferPayoutDialog.tsx` | `M` | P0-2.4 | Routage payout transfert via backend | Élevé |
| `src/components/ledger/DataIntegrityDialog.tsx` | `M` | P0-2.9 | Routage réparation via `LedgerRepository.repairAttribution` | Élevé |
| `src/pages/FinanceLedger.tsx` | `M` | P0-2.1..2.2 | Suppression écritures directes Client SDK Grand Livre | Élevé |

### Catégorie B — `REQUIRED_DEPENDENCY` / `PRE_EXISTING_OR_UNRELATED` (Décision humaine requise)

| Chemin | État Git | Phase | Description & Justification | Risque d'omission |
|---|---|---|---|---|
| `package.json` | `M` | Préexistant (antérieur à P0-1.3) | Bump `"firebase": "^12.13.0"` → `"^12.19.0"` (présent avant P0-1.3, utilisé pendant tous les builds/tests P0-1..P0-2.12) | Moyen : `npm ci` sur Vercel utilise `package-lock.json` |
| `package-lock.json` | `M` | Préexistant / P0-1 | Synchronisation lockfile pour `firebase@12.19.0` et dépendances de test (`1187+ / 142-`) | Moyen : doit accompagner `package.json` s'il est inclus |

### Catégorie C — `SECURITY_TESTS` (Tests unitaires & émulateurs de preuve)

| Chemin | État Git | Phase | Couverture |
|---|---|---|---|
| `src/tests/unit/security/ForensicLogWriteRouting.test.ts` | `M` | P0-2.7 | Fail-closed `ForensicLogRepository` (0 fallback `audit_logs`) |
| `src/tests/unit/security/P0SecurityRemediation.test.ts` | `M` | P0-2.7 | Règles cash verrouillées |
| `src/tests/unit/security/PhaseD4B24RulesHardening.test.ts` | `M` | P0-2.6 | Assertions strictes `idempotency_keys` & `branch_safes` |
| `src/tests/unit/security/P01AccountingSecurityFoundations.test.ts` | `??` | P0-1..1.2 | Fondations comptables, RBAC, HMAC V2 |
| `src/tests/unit/security/P02{1..9,11,12}*.test.ts` (10 fichiers) | `??` | P0-2.1..2.12 | Suites sécurité backend & Rules |
| `src/tests/e2e-p02{7,8,9,11,12}-emulator.ts` (5 fichiers) | `??` | P0-2.7..2.12 | Tests d'intégration live Emulator |

### Catégorie D — `SECURITY_REPORTS` (Preuves et rapports d'audit)

- `security/reports/finayiti-gap-analysis/**` (`??`, dont ce rapport P0-3.3.1) : documentation d'audit et de release.

---

## 3. Contrôles techniques (vérifiés sans modification)

- **Cohérence imports / compilation :** validée par `npm run lint` (`tsc --noEmit`, Exit code `0`) et `npm run build` (`vite build` + `esbuild server.ts` → `dist/`, `dist/server.cjs`, `api/_server.cjs`, Exit code `0`) après les dernières modifications P0-2.12.
- **Présence P0-2.11 & P0-2.12 :** `PayrollReversalAdminService.ts` et `PayrollSealingAdminService.ts` présents et câblés dans `server.ts`.
- **`firestore.rules` :** SHA-256 `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A` conforme ; aucune modification non documentée.
- **Secrets :** `0` secret détecté dans `git diff`.

---

## 4. Proposition exacte du lot de release & Séquencement recommandé

1. **Commit 1 (optionnel / décision humaine — `REQUIRED_DEPENDENCY`) :**
   `package.json`, `package-lock.json` *(à inclure si vous validez le bump `firebase@^12.19.0`, ou à commiter en premier pour garder le diff P0 pur)*.
2. **Commit 2 (obligatoire — `REQUIRED_RELEASE_P0` + `SECURITY_TESTS`) :**
   Tous les fichiers **Catégorie A** (obligatoires et interdépendants : `server.ts` importe `LedgerAdminService`, `CashContainerAdminService`, `PayrollReversalAdminService`, `PayrollSealingAdminService`, et le frontend migré appelle ces nouvelles routes) + tous les fichiers **Catégorie C** (`src/tests/unit/security/P0*`, `ForensicLogWriteRouting.test.ts`, `P0SecurityRemediation.test.ts`, `PhaseD4B24RulesHardening.test.ts`, `src/tests/e2e-p02*-emulator.ts`).
3. **Commit 3 (facultatif — `SECURITY_REPORTS`) :**
   `security/reports/finayiti-gap-analysis/**` (peut aussi être inclus dans le Commit 2 si souhaité dans un lot unique).
4. **À exclure :** aucun fichier secret/local (`.env.local`, etc. restent non suivis/ignorés).

---

## 5. Risques & Verdict

- **Risques résiduels :** `package.json`/`package-lock.json` datent d'avant P0-1.3 (décision humaine d'inclusion) ; avertissements LF/CRLF sur `CashTransferEngine.ts`, `TransferIntakeEngine.ts`, `TransferPayoutEngine.ts` (sans impact fonctionnel).
- **Verdict :** **`READY_FOR_RELEASE_REVIEW`** — Prêt pour autorisation explicite de commit/push puis reprise de P0-3.3.
