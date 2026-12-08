# P0-2.12 — Backend-Owned Atomic Payroll Sealing — FINOPS ERP

**Date :** 2026-12-08  
**Branche :** `main` | **HEAD de référence :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict :** **PASS**  
**`firestore.rules` :** Non modifié (SHA-256 inchangé : `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A`)

---

## 1. État Git initial
- **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
- **Avant P0-2.12 :** `26` fichiers modifiés (`M`) et `19` entrées non suivies (`??`, incluant P0-1 à P0-2.11 et P0-3.0).

## 2. Analyse du fonctionnement antérieur
- `PayrollRepository.sealCycleAtomic` exécutait côté navigateur `MessageQueue.persistAndPublishWithBatch` (écrivant `payroll_cycles` et `payslips` en `SEALED`), puis appelait `LedgerRepository.batchSave` (`/api/ledger/bulk-import`). En cas d'échec de l'étape comptable, le cycle restait partiellement scellé (`SEALED`) dans Firestore sans écritures GL correspondantes.

## 3. Architecture backend retenue
- Création de `src/domains/payroll/services/PayrollSealingAdminService.ts` et de la route `POST /api/payroll/cycles/:cycleId/seal` (`authenticateToken`) dans `server.ts`.
- Orchestration complète via `FinancialTransactionContext.execute` dans **une transaction Firestore unique** (toutes les lectures avant toutes les écritures).

## 4. Contrat de l'endpoint
- **Route :** `POST /api/payroll/cycles/:cycleId/seal`
- **Headers :** `Authorization: Bearer <Firebase ID Token>`, `x-idempotency-key`
- **Body :** `{ businessId, branchId?, skipMakerChecker?, records? }`
- **Réponse `200` :** `{ success: true, replayed, cycle, payslipsCount, ledgerTransactions, sealSignature }`
- **Codes d'erreur :** `401` (`UNAUTHENTICATED`), `403` (`FORBIDDEN_ROLE`, `FORBIDDEN_TENANT_ACCESS`, `FORBIDDEN_BRANCH_ACCESS`, `MAKER_CHECKER_VIOLATION`), `404` (`PAYROLL_CYCLE_NOT_FOUND`), `409` (`CYCLE_ALREADY_SEALED`, `CYCLE_CANCELLED_OR_REVERSED`, `UNBALANCED_JOURNAL_ENTRY`, `DUPLICATE_BUSINESS_REFERENCE`, `IDEMPOTENCY_*`), `400` (`EMPTY_PAYROLL_RECORDS`, `PAYROLL_TX_LIMIT_EXCEEDED`, `INVALID_*`).

## 5. Schémas et collections concernés
1. `payroll_cycles` (`status: "SEALED"`, `sealSignature`, `sealedAt`, `sealedBy`)
2. `payslips` (`status: "SEALED"`, `payroll_cycle_id`)
3. `payroll_records` (`status: "SEALED"`, `hashSignature`)
4. `ledger_transactions` (`status: "POSTED"`, `isImmutable: true`, `payroll_cycle_id`, `created_by`)
5. `ledger_reference_locks` (unicité de chaque référence comptable générée)
6. `idempotency_keys` (verrou idempotent lié à l'acteur)
7. `forensic_logs` (journal d'audit HMAC V2)

## 6. Garanties réelles d'atomicité
- Toutes les écritures ci-dessus s'exécutent dans **une transaction Firestore unique** via `FinancialTransactionContext.execute`. En cas d'échec d'audit HMAC, de référence dupliquée, d'écriture métier ou d'écriture GL, la transaction complète est annulée (**0** document persisté partiellement).

## 7. RBAC et contrôles Maker-Checker
- Double garde serveur : `BackendAuthorizationService.authorize({ operation: "LEDGER_WRITE" })` **ET** `hasPermission(preAuth.role, "canValidatePayroll")` (`src/permissions/role.permissions.ts`).
- Rôles autorisés : `OWNER`, `ADMIN`, `SUPER_ADMIN`.
- Rôles refusés : `AUDITOR`, tous caissiers (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, `TELLER`), `MANAGER` (`canValidatePayroll: false`), `ACCOUNTANT` (`canValidatePayroll: false`), `EMPLOYEE`, et tout rôle inconnu.
- Maker-Checker : `initiatorId === auth.uid` bloqué (`MAKER_CHECKER_VIOLATION`).

## 8. Idempotence et gestion de concurrence
- `PersistentIdempotencyService` via `FinancialTransactionContext.execute` (`operationName: "PAYROLL_CYCLE_SEAL"`) : même clé + même acteur + même payload → rejeu sûr (`replayed: true`) ; même clé + autre acteur → rejet (`IDEMPOTENCY_ACTOR_MISMATCH`) ; même clé + payload différent → rejet ; exécutions concurrentes → une seule écriture effective, la seconde échoue (`CYCLE_ALREADY_SEALED`) ou rejoue idempotemment.

## 9. Audit HMAC V2
- Scellement obligatoire via `FinancialAuditService.resolveStrictServerHmacSecret` + `computeStrictHmacV2` (`FORENSIC_HMAC_SECRET_V2`, >= 32 caractères, fail-closed si absent, jamais transmis au frontend).

## 10. Migration frontend
- `PayrollRepository.sealCycleBackend` ajoutée et appelée exclusivement par `PayrollRepository.sealCycleAtomic` (contexte navigateur) et `PayrollService.sealPayrollCycle`.
- Aucune mutation locale (`onUpdateCycle`, `toast.success`) n'est déclenchée avant confirmation backend ; toute erreur backend est propagée à `PayrollEngine.tsx`.

## 11. Résultats détaillés des tests
| Vérification | Périmètre | Résultat |
|---|---|---|
| `src/tests/unit/security/P0212PayrollSealingSecurity.test.ts` | 23 exigences sécurité/métier (atomicité, RBAC, `AUDITOR`, tenant/succursale, statuts, devises, idempotence, concurrence, rollback HMAC/payslips/GL, erreur réseau UI, 0 Client SDK) | **PASS — 6/6 tests** *(dans suite 8/8 fichiers, 96/96 tests)* |
| `src/tests/e2e-p0212-emulator.ts` | `127.0.0.1:8088` (`demo-finopsht-emulator`) : blocage `setDoc` client, persistance atomique cycle + payslips + GL + replay idempotent | **PASS — 3/3 checks** |
| `src/tests/e2e-p0211-emulator.ts` | Non-régression contrepassation paie sur émulateur | **PASS — 3/3 checks** |
| `npm run lint` (`tsc --noEmit`) | Typage complet | **PASS — Exit code 0** |
| `npm run build` | `vite build` + `esbuild server.ts` | **PASS — Exit code 0** |
| `git diff --check` | Hygiène Git | **PASS — Exit code 0** |

## 12. Recherche des écritures Client SDK résiduelles
- `PayrollEngine.tsx` et `usePayrollCalculation.ts` : **0** `setDoc`/`updateDoc`/`addDoc`/`writeBatch`.
- `PayrollRepository.ts` (`sealCycleAtomic`, `sealCycleBackend`, `reverseCycleBackend`) et `PayrollService.ts` (`sealPayrollCycle`, `reversePayrollCycle`) : **0** écriture Client SDK vers `payroll_cycles`, `payslips`, `payroll_records` ou `ledger_transactions`. *(Seules `commitPayrollCycle` pour création de brouillons `DRAFT` et `saveCycle`/`update` hors scellement conservent des appels `setDoc`/`updateDoc` de brouillons).*

## 13. Limites Firestore et volume
- Limite atomique imposée : `MAX_ATOMIC_PAYROLL_SEAL_RECORDS = 200` bulletins par cycle (`~2*200 + 15 = 415 < 500` écritures max d'une transaction Firestore). Au-delà de `200` bulletins, le backend rejette explicitement (`PAYROLL_TX_LIMIT_EXCEEDED`) plutôt que de compromettre l'atomicité.

## 14. Fichiers modifiés et créés
- **Créés :** `src/domains/payroll/services/PayrollSealingAdminService.ts`, `src/tests/unit/security/P0212PayrollSealingSecurity.test.ts`, `src/tests/e2e-p0212-emulator.ts`, `security/reports/finayiti-gap-analysis/p0-2-12/00_P0_2_12_BACKEND_OWNED_ATOMIC_PAYROLL_SEALING_REPORT.md`.
- **Modifiés :** `server.ts`, `src/repositories/PayrollRepository.ts`, `src/services/payroll/PayrollService.ts`, `src/tests/unit/security/P0211PayrollReversalSecurity.test.ts`.

## 15. État Git final
- `26` fichiers modifiés (`M`) + `22` entrées non suivies (`??`) sur `main` (`HEAD` `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`), sans aucun commit, push ou déploiement.

## 16. Risques résiduels
- Cycles dépassant `200` bulletins rejetés (`PAYROLL_TX_LIMIT_EXCEEDED`) tant qu'un découpage par lots explicitement orchestré n'est pas implémenté.
- Les écritures de brouillons (`commitPayrollCycle` en statut `DRAFT`) restent côté Client SDK (hors périmètre scellement).

## 17. Verdict
- **Verdict P0-2.12 :** **PASS**
