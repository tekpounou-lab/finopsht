# P0-2.11 — Migration Backend des Contrepassations de Paie et Suppression des Fallbacks Client SDK

**Date :** 2026-12-08  
**Branche :** `main` | **HEAD de référence :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict :** **PASS**  
**`firestore.rules` :** Non modifié (SHA-256 inchangé : `13753E301272D2B9EEF05F3804A359D001FAA61A4664B9409C88C40040FD214A`)

---

## 1. Architecture retenue et garanties d'atomicité

1. **`PayrollReversalAdminService.reversePayrollCycle` (`src/domains/payroll/services/PayrollReversalAdminService.ts`)** :
   - Orchestre **toutes** les écritures de contrepassation dans **une transaction Firestore unique** via `FinancialTransactionContext.execute` :
     - Toutes les lectures (`idempotency_keys`, `payroll_cycles/{cycleId}`, `payroll_records`, `ledger_transactions`) sont exécutées **avant** toute écriture.
     - Vérifications serveur : `BackendAuthorizationService` (`operation: "LEDGER_REVERSE"`, rôles autorisés `OWNER`, `ADMIN`, `ACCOUNTANT`, `SUPER_ADMIN` ; refus `AUDITOR`, tous caissiers, `MANAGER`, rôles inconnus), contrôle tenant & succursale, séparation Maker-Checker (`initiatorId === auth.uid` bloqué), vérification `status === "SEALED"`, verrou anti-double contrepassation (`CYCLE_ALREADY_REVERSED`), vérification d'équilibre comptable (`isBalanced !== false`), idempotence persistante liée à l'acteur (`idempotency_keys`) et audit forensique HMAC V2 (`forensic_logs`).
     - Écritures atomiques : nouveau cycle `DRAFT`, mise à jour `isReversed: true` sur le cycle original, bulletins inversés (`payroll_records`), écritures comptables inverses (`ledger_transactions`), propositions de recouvrement (`employee_receivables`, si Cas B), verrou `idempotency_keys` et `forensic_logs`.
     - Tout échec d'audit HMAC ou d'écriture métier annule l'intégralité de la transaction.
2. **Suppression du fallback Client SDK dans `PayrollService.sealPayrollCycle` (`src/services/payroll/PayrollService.ts`)** :
   - Conservation du chemin nominal `PayrollRepository.sealCycleAtomic` → `LedgerRepository.batchSave` (`POST /api/ledger/bulk-import`).
   - Suppression totale du bloc `catch (e)` qui effectuait des `setDoc` directs Client SDK sur `payroll_cycles`, `payroll_records` et `ledger_transactions`. Toute erreur backend remonte désormais à `PayrollEngine.tsx:246` sans marquer le cycle `SEALED`.
3. **`LedgerOrphanRemediationService`** :
   - Code mort conservé tel quel (aucune réactivation, exports publics préservés, 0 appelant actif dans `src/` ou `server.ts`, remplacé côté backend par `POST /api/ledger/entries/:txId/repair-attribution` et `POST /api/ledger/entries/:txId/reverse`).

---

## 2. Endpoints, contrats et fichiers modifiés

- **Endpoint créé :** `POST /api/payroll/cycles/:cycleId/reverse` dans `server.ts` (`authenticateToken`).
- **Fichiers créés :**
  - `src/domains/payroll/services/PayrollReversalAdminService.ts`
  - `src/tests/unit/security/P0211PayrollReversalSecurity.test.ts`
  - `src/tests/e2e-p0211-emulator.ts`
  - `security/reports/finayiti-gap-analysis/p0-2-11/00_P0_2_11_PAYROLL_REVERSAL_BACKEND_MIGRATION_REPORT.md`
- **Fichiers modifiés :**
  - `server.ts` (route `POST /api/payroll/cycles/:cycleId/reverse`)
  - `src/repositories/PayrollRepository.ts` (méthode `reverseCycleBackend`)
  - `src/services/payroll/PayrollService.ts` (suppression fallback `sealPayrollCycle` + migration `reversePayrollCycle` vers backend)

---

## 3. Résultats détaillés des tests et contrôles

| Vérification | Périmètre | Résultat |
|---|---|---|
| Émulateur live (`src/tests/e2e-p0211-emulator.ts`) | `127.0.0.1:8088` (`demo-finopsht-emulator`) : blocage `setDoc` client, persistance atomique cycle + GL, replay idempotent | **PASS — 3/3 checks** |
| Tests unitaires `P0211PayrollReversalSecurity.test.ts` | 12 exigences (atomicité, équilibre GL, RBAC, tenant/succursale, double contrepassation, concurrence, idempotence, rollback HMAC/métier, erreur `sealPayrollCycle` propagée, 0 écriture client dans `PayrollService.ts`) | **PASS — 5/5 tests** *(dans suite 11/11 fichiers, 111/111 tests)* |
| Vérification TypeScript | `npm run lint` (`tsc --noEmit`) | **PASS — Exit code 0** |
| Build de production | `npm run build` (`vite build` + `esbuild server.ts` → `dist/`, `dist/server.cjs`, `api/_server.cjs`) | **PASS — Exit code 0** |
| Hygiène Git | `git diff --check` | **PASS — Exit code 0** |
| Recherche statique `PayrollService.ts` | Références à `ledger_transactions` | **Uniquement `getDocs` en lecture (`L226`) — 0 écriture Client SDK** |

---

## 4. État Git avant / après P0-2.11

- **Avant P0-2.11 :** `25` fichiers modifiés (`M`) + `16` entrées non suivies (`??`).
- **Après P0-2.11 :** `26` fichiers modifiés (`M`, ajout de `src/services/payroll/PayrollService.ts`) + `19` entrées non suivies (`??`, ajout de `PayrollReversalAdminService.ts`, `P0211PayrollReversalSecurity.test.ts`, `e2e-p0211-emulator.ts` et du présent dossier rapport) sur `main` (`HEAD` `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`), sans aucun commit, push ou déploiement.

---

## 5. Limites restantes & Verdict

- **Limites restantes :** `PayrollRepository.sealCycleAtomic` effectue encore côté client les écritures `payroll_cycles` / `payslips` via `MessageQueue.persistAndPublishWithBatch` avant d'appeler `LedgerRepository.batchSave` (ce qui est conforme au périmètre P0-2.11 qui conservait le chemin nominal existant) ; en dehors de `PayrollService.ts`, `LedgerSeedService.ts` (seed dev) et `LedgerOrphanRemediationService.ts` (code mort) restent bloqués par `firestore.rules`.
- **Verdict P0-2.11 :** **PASS**
