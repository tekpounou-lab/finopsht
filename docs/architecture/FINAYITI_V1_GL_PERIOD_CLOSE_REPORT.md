# FINAYITI V1 — RAPPORT CLÔTURE PÉRIODIQUE DU GRAND LIVRE (LOT B)

**Statut :** **`PARTIAL`** (modèle, transactions atomiques, blocage écritures rétroactives, RBAC, audit forensic, `7/7` tests unitaires + non-régression Grand Livre **PASS** ; exécution Emulator Firestore **`NOT_VERIFIED`**).

---

## 1. Architecture et règles comptables implémentées

- **Service :** `src/domains/accounting/services/AccountingPeriodService.ts` + intégration `LedgerAdminService.ts` + routes `server.ts` (`/api/accounting/periods`, `/:periodKey/close`, `/:periodKey/reopen`) + `firestore.rules` (`match /accounting_periods/{periodId}`, `allow write: if false`).
- **Modèle de période :** Clé mensuelle `YYYY-MM` (`accounting_periods/${businessId}_${periodKey}`), statuts `OPEN` | `CLOSED`.
- **Contrôles préalables à la clôture (`closePeriod`) :**
  1. **RBAC :** `OWNER`, `ACCOUNTANT`, `SUPER_ADMIN` uniquement (`FORBIDDEN_ROLE` sinon).
  2. **Aucune écriture en attente :** rejette (`409 PERIOD_CLOSE_BLOCKED_PENDING_ENTRIES`) si une écriture de la période est en statut `PENDING`, `DRAFT`, `TEMP`, `PENDING_IMPORT` ou `REOPENED`.
  3. **Équilibre comptable :** rejette (`409 PERIOD_CLOSE_UNBALANCED`) si `debitCents !== creditCents` sur une écriture active ; calcule le résumé par devise (`entryCount`, `postedCount`, `totalDebitsByCurrency`, `totalCreditsByCurrency`, `netResultByCurrency`).
  4. **Protection concurrence & double clôture :** `adminDb.runTransaction` relit l'état et rejette `409 PERIOD_ALREADY_CLOSED` si déjà `CLOSED` ; écrit `ACCOUNTING_PERIOD_CLOSED` dans `forensic_logs` atomiquement.
- **Protection écritures rétroactives (`LedgerAdminService.createLedgerEntry`) :**
  - Lit `accounting_periods/${businessId}_${periodKey}` dans la transaction atomique `prepareReads` ; bloque (`409 ACCOUNTING_PERIOD_CLOSED`) toute nouvelle écriture dans une période clôturée.
- **Décision métier documentée (réouverture exceptionnelle) :**
  - La réouverture (`POST /api/accounting/periods/:periodKey/reopen`) est **strictement restreinte** à `OWNER` et `SUPER_ADMIN` (`ACCOUNTANT` refusé) avec motif explicite obligatoire (`>= 5` caractères) et journalisation `ACCOUNTING_PERIOD_REOPENED`.

---

## 2. Tests et validation

- `src/tests/unit/accounting/AccountingPeriodClose.test.ts` : **7/7 PASS**.
- Non-régression : `P021BackendLedgerWrites.test.ts` (**5/5 PASS**) et `AccountingEngine.test.ts` (**3/3 PASS**).
- `node dist/server.cjs` : `POST /api/accounting/periods/2026-03/close` -> `401` sans token, `503` *fail-closed* avec jeton invalide.
- **Non exécuté :** Tests Emulator Firestore (`java` absent).
