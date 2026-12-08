# P0-2.10 — Vérification Finale des Producteurs Legacy du Grand Livre

**Date :** 2026-12-08  
**Mode :** Audit strictement READ-ONLY (aucune modification de code, de règles, de données Production, ni commit/push/déploiement)  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict :** **`FAIL`** *(1 voie d'écriture Client SDK active trouvée dans `PayrollService.reversePayrollCycle`, plus 1 fallback Client SDK dans `PayrollService.sealPayrollCycle` ; `LedgerOrphanRemediationService` est du code mort non appelé).*

---

## 1. Synthèse chiffrée

| Indicateur | Valeur observée |
|---|---|
| Services examinés | **2** (`PayrollService.ts`, `LedgerOrphanRemediationService.ts`) |
| Producteurs / points d'écriture `ledger_transactions` examinés | **3** (`PayrollService.sealPayrollCycle:916-921`, `PayrollService.reversePayrollCycle:1279-1284`, `LedgerOrphanRemediationService.remediateOrphans:266-278`) |
| Voies d'écriture Client SDK actives | **1** (`PayrollService.reversePayrollCycle:1279-1284`, appelée depuis `PayrollEngine.tsx:260` → `usePayrollCalculation.ts:201`) |
| Voies fallback Client SDK référencées dans parcours actif | **1** (`PayrollService.sealPayrollCycle:916-921`, fallback sur échec de `PayrollRepository.sealCycleAtomic`) |
| Voies mortes (aucun appelant UI/auto) & bloquées par `firestore.rules` | **1** (`LedgerOrphanRemediationService.remediateOrphans:266-278`) |

---

## 2. Analyse détaillée par producteur

### 2.1 `LedgerOrphanRemediationService.ts` (`L266-278`)
- **Appel d'écriture localisé :** `writeBatch(db)` (`L266`) → `doc(db, "ledger_transactions", item.id)` (`L270`) → `batch.set(...)`.
- **Chaîne d'appels :** Exporté par `src/services/AccountingEngine.ts:760,780` (`remediateOrphanTransactions`). **Aucun** composant React, page, hook, repository ou tâche automatique dans `src/` ou `server.ts` n'appelle `remediateOrphanTransactions` ni `LedgerOrphanRemediationService.remediateOrphans`.
- **Classification :** **Code mort** (outil de réparation manuel legacy non câblé).
- **Blocage `firestore.rules` :** Oui (`allow create, update, delete: if false;` à `L1433`).
- **Remplacement backend existant :** `LedgerAdminService.repairAttribution` (`POST /api/ledger/entries/:txId/repair-attribution`, P0-2.9) pour brouillons et `LedgerAdminService.reverseLedgerEntry` (`POST /api/ledger/entries/:txId/reverse`) pour écritures `POSTED`/`LOCKED`.
- **Conséquences fonctionnelles :** Aucune (code non appelé).

### 2.2 `PayrollService.sealPayrollCycle` (`src/services/payroll/PayrollService.ts:916-921`)
- **Appel d'écriture localisé :** `const txRef = doc(db, "ledger_transactions", tx.id); await setDoc(txRef, ...)` (`L916-921`), dans le bloc `catch (e)` (`L889-925`).
- **Chaîne d'appels :** `src/pages/PayrollEngine.tsx:238` → `src/domains/payroll/hooks/usePayrollCalculation.ts:181` → `PayrollService.sealPayrollCycle`.
- **Comportement réel :** Appelle d'abord `PayrollRepository.sealCycleAtomic` (`L880-888`), qui côté client délègue les écritures `ledger_transactions` à `LedgerRepository.batchSave` (`POST /api/ledger/bulk-import` → `LedgerAdminService`). Le `setDoc` Client SDK (`L916-921`) n'est exécuté qu'en **fallback** si `sealCycleAtomic` échoue.
- **Classification :** **Voie legacy de fallback encore référencée** dans un parcours actif.
- **Blocage `firestore.rules` :** Oui (`PERMISSION_DENIED` si le fallback se déclenche).
- **Remplacement backend existant :** `LedgerRepository.batchSave` / `POST /api/ledger/bulk-import` (déjà utilisé sur le chemin nominal) ; le fallback `catch` doit être supprimé pour échouer proprement (fail-closed).
- **Conséquences fonctionnelles :** En cas d'erreur de `sealCycleAtomic`, le fallback échoue silencieusement ou provoque une incohérence entre état UI (`onAddTransaction`) et base de données.

### 2.3 `PayrollService.reversePayrollCycle` (`src/services/payroll/PayrollService.ts:1279-1284`) — **VOIE ACTIVE**
- **Appel d'écriture localisé :** `const txRef = doc(db, "ledger_transactions", tx.id); await setDoc(txRef, ...)` (`L1279-1284`).
- **Chaîne d'appels :** `src/pages/PayrollEngine.tsx:260` → `src/domains/payroll/hooks/usePayrollCalculation.ts:201` → `PayrollService.reversePayrollCycle`.
- **Comportement réel :** N'appelle **aucun** endpoint backend (`LedgerRepository.reverseTransaction` ou `POST /api/ledger/*`). Exécute **systématiquement** des écritures directes Client SDK `setDoc` sur `payroll_cycles`, `payroll_records`, **`ledger_transactions`** (`L1279-1284`) et `employee_receivables`, puis **avale toute erreur dans `catch (e)` (`L1298-1300`)** avec un simple `console.warn` tout en retournant `{ reversalCycle, reversalRecords, recoveryProposals }` à l'UI comme si l'opération avait réussi !
- **Classification :** **Écriture Client SDK réellement exécutée / Fonctionnalité active**.
- **Blocage `firestore.rules` :** Oui — sous les règles P0-2.5+, l'écriture dans `ledger_transactions` est systématiquement rejetée (`PERMISSION_DENIED`).
- **Remplacement backend existant :** `LedgerAdminService.reverseLedgerEntry` (`POST /api/ledger/entries/:txId/reverse`) et `LedgerAdminService.bulkImportLedgerEntries` (`POST /api/ledger/bulk-import`), non encore câblés dans `PayrollService.reversePayrollCycle`.
- **Conséquences fonctionnelles :** Échec silencieux de la persistance des écritures de contrepassation paie dans `ledger_transactions` lorsque `firestore.rules` est actif (désynchronisation critique UI vs Grand Livre).

---

## 3. Vérification des écritures officielles via `LedgerAdminService`

Les écritures officielles du Grand Livre (`LedgerRepository.save`, `batchSave`, `bulkImportWithAudit`, `reverseTransaction`, `batchDeleteTransactions`, `repairAttribution` et les moteurs cash/transferts) passent bien par `LedgerAdminService` (`POST /api/ledger/entries`, `/bulk-import`, `/:txId/reverse`, `/batch-delete`, `/:txId/repair-attribution`) et `FinancialTransactionContext`, avec `BackendAuthorizationService`, idempotence et audit HMAC V2. **Seul `PayrollService.reversePayrollCycle` (et le fallback `catch` de `sealPayrollCycle`) échappe encore à ce chemin.**

---

## 4. Verdict

- **Verdict P0-2.10 :** **`FAIL`**
- **Action requise avant release Production :** Migrer `PayrollService.reversePayrollCycle` (`L1279-1284`) vers `LedgerRepository` / backend (`LedgerAdminService`) et supprimer le fallback Client SDK de `PayrollService.sealPayrollCycle` (`L889-925`).
