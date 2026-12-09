# FINOPS V1 — VALIDATION RUNTIME AUTHENTIFIÉE CLÔTURE GL (LOT 3)

**Date :** 2026-12-08  
**Statut global :** **`BLOCKED`** (validation HTTP authentifiée sur Emulator impossible sans Java) / **`NOT_VERIFIED`**

---

## 1. État des contrôles LOT 3

| Contrôle | Statut | Détail / Preuve |
|---|---|---|
| Exécution HTTP authentifiée sur `node dist/server.cjs` avec Auth + Firestore Emulator (`OWNER`, `ACCOUNTANT`, `SUPER_ADMIN`, `MANAGER`, `AUDITOR`, `MASTER_HEAD_TELLER`) | **`BLOCKED`** / **`NOT_VERIFIED`** | `java` absent sur l'hôte -> Firestore Emulator (`127.0.0.1:8088`) non démarrable. |
| Double clôture, écriture rétroactive, écriture en attente/déséquilibrée, réouverture & audit forensic en runtime HTTP réel | **`BLOCKED`** / **`NOT_VERIFIED`** | Dépend d'un jeton Auth Emulator vérifié et d'une écriture Admin SDK sur Firestore Emulator. |
| Preuves antérieures déjà vérifiées (hors Emulator) | `TESTED` (unitaires) | `AccountingPeriodClose.test.ts` (**7/7 PASS**), `P021BackendLedgerWrites.test.ts` (**5/5 PASS**), `POST /api/accounting/periods/2026-03/close` sur `dist/server.cjs` = `401` sans token / `503` *fail-closed* sans Admin SDK. |

---

## 2. Chemins d'écriture alternatifs inspectés (statique)

- `LedgerAdminService.createLedgerEntry` vérifie `accounting_periods/${businessId}_${periodKey}` dans sa transaction atomique (`prepareReads` / `validateAndWrite`).
- `firestore.rules` bloque toute écriture client directe sur `ledger_transactions` et `accounting_periods` (`allow create, update, delete: if false`).
- **Réserve :** La validation runtime effective de ces règles et endpoints reste **`NOT_VERIFIED`** tant que l'émulateur Firestore n'est pas exécuté.
