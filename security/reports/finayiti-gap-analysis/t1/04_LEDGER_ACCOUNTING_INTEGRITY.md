# 04 — INTÉGRITÉ COMPTABLE DU GRAND LIVRE (`ledger_transactions`)

## 1. Modèle Comptable Réel (`src/types.ts:429-522`)
- **Collection faisant autorité :** `ledger_transactions` (et non `ledger_entries`, même si `interface LedgerEntry` existe en `L511-522`).
- **Double entrée sur document unique :** chaque document `LedgerTransaction` porte `debit_account_code`, `credit_account_code`, `amount_cents`, `debit_amount_cents`, `credit_amount_cents`, `currency` (`"HTG" | "USD"`), `status` (`"PENDING" | "POSTED" | "LOCKED" | "REVERSED"`), `till_id`, `till_session_id`, `isImmutable`, `signerId`.
- **Annulations & Contrepassations :** `LedgerRepository.reverseTransaction` (`L256`) crée une écriture miroir (`isReversal: true`, `referenceTransactionId`) avec débit/crédit inversés.

## 2. Scénarios d'Abus Évalués (Analyse Statique)

| # | Scénario d'abus | Exploitable via Client SDK ? | Contrôles existants |
|---|---|---|---|
| 1 | Écriture déséquilibrée (`debit != credit`) | **OUI (`CONFIRMED`)** | Validé par `LedgerSanitizer` / `validateLedgerForeignKeys` en JS uniquement, **non vérifié** par `firestore.rules:1455` |
| 2 | Écriture pour un autre tenant | **NON (`NOT_REPRODUCED`)** | Bloqué par `isNonAuditorTenantMember(getBusinessId(request.resource.data))` |
| 3 | Compte comptable inexistant | **OUI (`CONFIRMED`)** | Non vérifié dans `firestore.rules` |
| 4 | Montant négatif ou hors limites | **OUI (`CONFIRMED`)** | `firestore.rules:1455` ne vérifie pas `amount_cents > 0` |
| 5 | Modification d'une écriture `POSTED`/`LOCKED` | **OUI pour Finance/Manager (`CONFIRMED`)** | `firestore.rules:1456` autorise `update` à `isTenantFinanceOrManager` sans vérifier `resource.data.status != 'LOCKED'` ni `isImmutable != true` |
| 6 | Réutilisation d'une référence | **POSSIBLE** | Pas de contrainte d'unicité Firestore hors clés d'idempotence serveur |
| 7 | Injection d'une devise incorrecte | **OUI (`CONFIRMED`)** | Non vérifié par `firestore.rules:1455` |
| 8 | Fausse attribution à une caisse (`till_id`) | **OUI (`CONFIRMED`)** | Non vérifié par `firestore.rules:1455` |
| 9 | Double comptabilisation | **POSSIBLE** côté client | Protégé côté serveur uniquement sur transferts/payouts |
| 10 | Contournement du workflow Maker-Checker | **OUI (`CONFIRMED`)** | Tout membre non-auditeur peut insérer une écriture `status: "POSTED"` directement dans `ledger_transactions` via Client SDK |
